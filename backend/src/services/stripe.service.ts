import { Injectable, Logger } from "@nestjs/common";
import Stripe from 'stripe';

/** metadata.source on invoices created by the surcharge flow; only these are reused as the due invoice. */
export const INVOICE_SOURCE_TAG = 'checkout-surcharge';

/**
 * Footer of the invoices this flow creates; Stripe prints it on the invoice PDF and the receipt PDF.
 * Setting a footer replaces the Dashboard's default footer, so its Terms of Service line is repeated here,
 * followed by the credit card surcharge disclosure shown on the payment page (StripeCheckout.tsx).
 */
const INVOICE_TERMS_LINE = 'Payment of invoice indicates agreement to our Terms of Service: https://thewell.solutions/terms-of-service/';
export const INVOICE_FOOTER = [
    INVOICE_TERMS_LINE,
    'Credit cards only: a surcharge of up to 3% may apply and does not exceed our cost of card acceptance. No surcharge for debit cards, ACH or bank transfer.',
].join('\n\n');
/** Footer for clients whose surcharge is bypassed in Zoho (Bypass_CC_Surcharge = Yes): no surcharge disclosure. */
export const INVOICE_FOOTER_NO_SURCHARGE = INVOICE_TERMS_LINE;

export interface InvoiceLine {
    amount: number;
    description: string;
}

@Injectable()
export class StripeService {
    private readonly logger = new Logger(StripeService.name);
    private stripe: Stripe;

    constructor() {
        this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    }

    /**
     * Retrieves a Stripe customer by their ID
     * @param customerId The ID of the Stripe customer
     * @returns The Stripe customer object
     */
    async getInvoice(invoiceId: string): Promise<Stripe.Invoice> {
        try {
            const invoice = await this.stripe.invoices.retrieve(invoiceId);
            return invoice;
        } catch (error) {
            throw new Error(`Failed to retrieve invoice: ${error.message}`);
        }
    }

    async getPaymentIntent(paymentIntentId: string): Promise<{ status: string, amount: number, currency: string }> {
        try {
            const paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
            return {
                status: paymentIntent.status,
                amount: paymentIntent.amount,
                currency: paymentIntent.currency
            };
        } catch (error) {
            throw new Error(`Failed to check payment status: ${error.message}`);
        }
    }

    async getPaymentMethod(paymentMethodId: string): Promise<string> {
        try {
            const paymentMethod = await this.stripe.paymentMethods.retrieve(paymentMethodId);
            if (paymentMethod.type === 'us_bank_account') {
                return 'ACH';
            } else if (paymentMethod.type === 'card') {
                return 'Credit Card/Debit Card';
            } else {
                return 'Bank Transfer';
            }
        } catch (error) {
            throw new Error(`Failed to retrieve payment method: ${error.message}`);
        }
    }

    /** Methods allowed per payment kind. Bank transfer cannot be saved for later charges, so only one-time payments offer it. */
    static paymentMethodTypes(withBankTransfer: boolean): Stripe.InvoiceCreateParams.PaymentSettings.PaymentMethodType[] {
        return withBankTransfer ? ['card', 'us_bank_account', 'customer_balance'] : ['card', 'us_bank_account'];
    }

    /**
     * Methods set on a one-time invoice itself. Bank transfer is left out so the invoice PDF and the hosted
     * invoice page show no bank account details: a bank transfer to those details would pay a total that may
     * include the credit card surcharge. Bank transfer is still paid through our own PaymentIntent, which is
     * attached to the invoice only after it succeeds.
     */
    private static readonly INVOICE_PAYMENT_METHOD_TYPES: Stripe.InvoiceCreateParams.PaymentSettings.PaymentMethodType[] = ['card', 'us_bank_account'];

    /**
     * Stripe's card surcharge field (`amount_details.surcharge`) is a public preview that needs this API
     * version (https://docs.stripe.com/payments/cards/surcharge). It is sent only on the PaymentIntent calls
     * of a surcharged one-time payment; every other call keeps the SDK's default version. Stripe does not
     * offer it on invoice-owned PaymentIntents, so subscription payments do not carry it.
     */
    static readonly SURCHARGE_API_VERSION = '2026-03-25.preview';

    private static readonly CUSTOMER_BALANCE_OPTIONS = {
        bank_transfer: { type: 'us_bank_transfer' as const },
        funding_type: 'bank_transfer' as const,
    };

    /**
     * Creates and finalizes a one-time checkout invoice: the given lines plus, when there is one,
     * a separate credit card surcharge line. It is paid by our own PaymentIntent
     * (createPaymentIntent, then attachPaidPaymentIntent), so Stripe does not auto-advance it. Amounts are in cents.
     */
    async createSurchargedInvoice(params: {
        recordId: string;
        customerId: string;
        lines: InvoiceLine[];
        surcharge: number;
        surchargeRate: number | null;
        yeeldTransactionId: string | null;
        /** false for clients with Bypass_CC_Surcharge = Yes: the footer leaves out the surcharge disclosure. */
        surchargeDisclosure?: boolean;
    }): Promise<Stripe.Invoice> {
        const { recordId, customerId, lines, surcharge, surchargeRate, yeeldTransactionId, surchargeDisclosure = true } = params;
        try {
            const invoice = await this.stripe.invoices.create({
                customer: customerId,
                collection_method: 'send_invoice',
                days_until_due: 0,
                auto_advance: false,
                footer: surchargeDisclosure ? INVOICE_FOOTER : INVOICE_FOOTER_NO_SURCHARGE,
                metadata: StripeService.invoiceMetadata(recordId, yeeldTransactionId),
                payment_settings: {
                    payment_method_types: StripeService.INVOICE_PAYMENT_METHOD_TYPES,
                },
            });

            for (const line of lines) {
                await this.stripe.invoiceItems.create({
                    customer: customerId,
                    amount: line.amount,
                    currency: 'usd',
                    invoice: invoice.id,
                    description: line.description,
                });
            }

            if (surcharge > 0) {
                await this.stripe.invoiceItems.create({
                    customer: customerId,
                    amount: surcharge,
                    currency: 'usd',
                    invoice: invoice.id,
                    description: StripeService.surchargeDescription(surchargeRate),
                });
            }

            return await this.stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
        } catch (error) {
            throw new Error(`Failed to create invoice: ${error.message}`);
        }
    }

    /**
     * Creates an unconfirmed PaymentIntent of our own for a one-time invoice total. It is not attached to the
     * invoice yet: Stripe's surcharge field is not available on invoice payments, so the PaymentIntent is
     * attached only after it succeeds (attachPaidPaymentIntent). A credit card surcharge (cents) is passed as
     * `amount_details.surcharge`; the amount already includes it. `saveForLater` keeps the payment method for
     * the scheduled subscription that follows a one-time setup fee.
     */
    async createPaymentIntent(
        invoice: Stripe.Invoice,
        recordId: string,
        yeeldTransactionId: string | null,
        surcharge: number,
        options: { withBankTransfer: boolean; saveForLater: boolean },
    ): Promise<Stripe.PaymentIntent> {
        try {
            const params: Stripe.PaymentIntentCreateParams = {
                amount: invoice.amount_due,
                currency: 'usd',
                customer: typeof invoice.customer === 'string' ? invoice.customer : invoice.customer.id,
                payment_method_types: StripeService.paymentMethodTypes(options.withBankTransfer),
                ...(options.withBankTransfer ? { payment_method_options: { customer_balance: StripeService.CUSTOMER_BALANCE_OPTIONS } } : {}),
                ...(options.saveForLater ? { setup_future_usage: 'off_session' as const } : {}),
                metadata: {
                    recordId: recordId,
                    invoiceId: invoice.id,
                    ...(yeeldTransactionId ? { yeeldTransactionId } : {}),
                },
            };
            if (surcharge > 0) {
                // Yeeld already caps the surcharge, so Stripe's own maximum check is not applied.
                (params as any).amount_details = { surcharge: { amount: surcharge, enforce_validation: 'disabled' } };
                return await this.stripe.paymentIntents.create(params, { apiVersion: StripeService.SURCHARGE_API_VERSION });
            }
            return await this.stripe.paymentIntents.create(params);
        } catch (error) {
            throw new Error(`Failed to create payment intent: ${error.message}`);
        }
    }

    /**
     * Attaches our succeeded PaymentIntent to its one-time invoice, which marks the invoice paid. Safe to call
     * more than once (pay and the webhook both call it): an invoice that is already paid is left alone.
     */
    async attachPaidPaymentIntent(invoiceId: string, paymentIntentId: string): Promise<void> {
        const invoice = await this.stripe.invoices.retrieve(invoiceId);
        if (invoice.status === 'paid') {
            return;
        }
        try {
            await this.stripe.invoices.attachPayment(invoiceId, { payment_intent: paymentIntentId });
        } catch (error) {
            // Two callers at once: the other one attached it first.
            const again = await this.stripe.invoices.retrieve(invoiceId);
            if (again.status !== 'paid') {
                throw new Error(`Failed to attach payment ${paymentIntentId} to invoice ${invoiceId}: ${error.message}`);
            }
        }
    }

    /**
     * Creates an incomplete monthly subscription whose first invoice carries the credit card surcharge.
     * The surcharge is a pending invoice item, which Stripe pulls into the subscription's first invoice
     * only, so renewals are never surcharged. The first invoice is tagged like one-time invoices.
     */
    async createSurchargedSubscription(params: {
        recordId: string;
        customerId: string;
        items: { price: string; quantity: number }[];
        surcharge: number;
        surchargeRate: number | null;
        yeeldTransactionId: string | null;
    }): Promise<{ subscription: Stripe.Subscription; invoice: Stripe.Invoice }> {
        const { recordId, customerId, items, surcharge, surchargeRate, yeeldTransactionId } = params;
        let surchargeItemId: string | null = null;
        try {
            if (surcharge > 0) {
                const surchargeItem = await this.stripe.invoiceItems.create({
                    customer: customerId,
                    amount: surcharge,
                    currency: 'usd',
                    description: StripeService.surchargeDescription(surchargeRate),
                    metadata: { recordId },
                });
                surchargeItemId = surchargeItem.id;
            }

            const subscription = await this.stripe.subscriptions.create({
                customer: customerId,
                items,
                payment_behavior: 'default_incomplete',
                payment_settings: {
                    payment_method_types: StripeService.paymentMethodTypes(false),
                    save_default_payment_method: 'on_subscription',
                },
                collection_method: 'charge_automatically',
                metadata: { recordId },
                expand: ['latest_invoice'],
            });
            surchargeItemId = null;

            const latestInvoice = subscription.latest_invoice as Stripe.Invoice;
            const invoice = await this.stripe.invoices.update(latestInvoice.id, {
                metadata: StripeService.invoiceMetadata(recordId, yeeldTransactionId),
            });
            return { subscription, invoice };
        } catch (error) {
            if (surchargeItemId) {
                // Never leave a stray pending surcharge that a later invoice would pick up.
                await this.stripe.invoiceItems.del(surchargeItemId).catch(() => undefined);
            }
            throw new Error(`Failed to create subscription: ${error.message}`);
        }
    }

    /** Unit price of a Stripe Price in cents (monthly subscription items). */
    async getPriceUnitAmount(priceId: string): Promise<number> {
        try {
            const price = await this.stripe.prices.retrieve(priceId);
            if (price.unit_amount === null) {
                throw new Error(`Price ${priceId} has no unit amount`);
            }
            return price.unit_amount;
        } catch (error) {
            throw new Error(`Failed to retrieve price: ${error.message}`);
        }
    }

    /** The PaymentIntent Stripe created for an invoice (subscription invoices), if any. */
    async getInvoicePaymentIntent(invoiceId: string): Promise<Stripe.PaymentIntent | null> {
        try {
            const invoice = await this.stripe.invoices.retrieve(invoiceId, { expand: ['payments'] });
            const payment = invoice.payments?.data?.find((p) => p.payment?.payment_intent);
            const paymentIntent = payment?.payment?.payment_intent;
            if (!paymentIntent) {
                return null;
            }
            return typeof paymentIntent === 'string' ? await this.stripe.paymentIntents.retrieve(paymentIntent) : paymentIntent;
        } catch (error) {
            throw new Error(`Failed to retrieve invoice payment: ${error.message}`);
        }
    }

    /** Subscription id of a subscription invoice (API basil: invoice.parent.subscription_details). */
    static invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
        const subscription = invoice.parent?.subscription_details?.subscription;
        if (!subscription) {
            return null;
        }
        return typeof subscription === 'string' ? subscription : subscription.id;
    }

    /** Cancels a subscription that was never paid; Stripe voids its open first invoice. */
    async cancelIncompleteSubscription(subscriptionId: string): Promise<void> {
        try {
            const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
            if (['incomplete', 'past_due', 'unpaid'].includes(subscription.status)) {
                await this.stripe.subscriptions.cancel(subscriptionId);
            }
        } catch (error) {
            throw new Error(`Failed to cancel subscription: ${error.message}`);
        }
    }

    /**
     * Confirms a PaymentIntent with a ConfirmationToken from the Payment Element. A surcharged PaymentIntent is
     * confirmed with the surcharge API version so its `amount_details.surcharge` is kept.
     * Stripe errors (e.g. card declines) are rethrown unchanged so callers can read `type`.
     */
    async confirmPaymentIntent(paymentIntentId: string, confirmationTokenId: string, returnUrl: string, surcharged: boolean): Promise<Stripe.PaymentIntent> {
        return this.stripe.paymentIntents.confirm(paymentIntentId, {
            confirmation_token: confirmationTokenId,
            return_url: returnUrl,
        }, surcharged ? { apiVersion: StripeService.SURCHARGE_API_VERSION } : undefined);
    }

    async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
        try {
            await this.stripe.paymentIntents.cancel(paymentIntentId);
        } catch (error) {
            throw new Error(`Failed to cancel payment intent: ${error.message}`);
        }
    }

    /** Voids the invoice if it is still open; does nothing otherwise. */
    async voidUnpaidInvoice(invoiceId: string): Promise<void> {
        try {
            const invoice = await this.stripe.invoices.retrieve(invoiceId);
            if (invoice.status === 'open') {
                await this.stripe.invoices.voidInvoice(invoiceId);
            }
        } catch (error) {
            throw new Error(`Failed to void invoice: ${error.message}`);
        }
    }

    /**
     * Discards an unpaid invoice: cancels the unpaid subscription of a subscription invoice (Stripe voids its
     * first invoice), then voids the invoice if it is still open.
     */
    async discardUnpaidInvoice(invoice: Stripe.Invoice): Promise<void> {
        const subscriptionId = StripeService.invoiceSubscriptionId(invoice);
        if (subscriptionId) {
            await this.cancelIncompleteSubscription(subscriptionId);
        }
        await this.voidUnpaidInvoice(invoice.id);
    }

    /**
     * Discards the per-method invoices (card, bank) that were not paid, once a payment goes through,
     * so only the paid invoice is left. Never throws: the payment itself is not affected.
     */
    async voidUnusedInvoices(record: { cardInvoiceId?: string | null; bankInvoiceId?: string | null } | null, paidInvoiceId: string): Promise<void> {
        const unused = [...new Set([record?.cardInvoiceId, record?.bankInvoiceId])].filter((id) => id && id !== paidInvoiceId);
        for (const id of unused) {
            try {
                const invoice = await this.getInvoice(id);
                if (invoice.status === 'open') {
                    await this.discardUnpaidInvoice(invoice);
                }
            } catch (error) {
                this.logger.error(`Could not discard unused invoice ${id}: ${error.message}`);
            }
        }
    }

    async retrieveConfirmationToken(confirmationTokenId: string): Promise<Stripe.ConfirmationToken> {
        try {
            return await this.stripe.confirmationTokens.retrieve(confirmationTokenId);
        } catch (error) {
            throw new Error(`Failed to retrieve confirmation token: ${error.message}`);
        }
    }

    async retrievePaymentIntent(paymentId: string): Promise<Stripe.PaymentIntent> {
        try {
            return await this.stripe.paymentIntents.retrieve(paymentId);
        } catch (error) {
            throw new Error(`Failed to retrieve payment intent: ${error.message}`);
        }
    }

    private static invoiceMetadata(recordId: string, yeeldTransactionId: string | null): Record<string, string> {
        return {
            recordId,
            source: INVOICE_SOURCE_TAG,
            ...(yeeldTransactionId ? { yeeldTransactionId } : {}),
        };
    }

    private static surchargeDescription(surchargeRate: number | null): string {
        return surchargeRate !== null ? `Credit card surcharge (${surchargeRate}%)` : 'Credit card surcharge';
    }

    async createScheduledSubscription(record: Record<string, any>) {
        try {
            const MonthlyItem = record.invoiceItems.find(i => i.frequency === "Monthly");
            const subscriptionScheduledDays = parseInt(record.subscriptionScheduledDays, 10);
            const startDate = Math.floor(Date.now() / 1000) + subscriptionScheduledDays * 24 * 60 * 60;
            await this.stripe.subscriptionSchedules.create({
                customer: record.stripeCustomerId,
                start_date: startDate,
                end_behavior: 'release',
                phases: [
                    {
                        items: [
                            {
                                price: MonthlyItem.stripePriceId,
                                quantity: parseInt(MonthlyItem.quantity) || 1,
                            },
                        ],
                        iterations: 12,
                    },
                ],
            });
        } catch (error) {
            throw new Error(`Failed to create scheduled subscription: ${error.message}`);
        }
    }
}