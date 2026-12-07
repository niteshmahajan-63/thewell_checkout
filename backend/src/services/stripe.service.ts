import { Injectable, Logger } from "@nestjs/common";
import Stripe from 'stripe';

/** metadata.source on invoices created by the surcharge flow; only these are reused as the due invoice. */
export const INVOICE_SOURCE_TAG = 'checkout-surcharge';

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

    private static readonly CUSTOMER_BALANCE_OPTIONS = {
        bank_transfer: { type: 'us_bank_transfer' as const },
        funding_type: 'bank_transfer' as const,
    };

    /**
     * Creates and finalizes a one-time checkout invoice: the given lines plus, when there is one,
     * a separate credit card surcharge line. It is paid by our own PaymentIntent
     * (createAttachedPaymentIntent), so Stripe does not auto-advance it. Amounts are in cents.
     */
    async createSurchargedInvoice(params: {
        recordId: string;
        customerId: string;
        lines: InvoiceLine[];
        surcharge: number;
        surchargeRate: number | null;
        yeeldTransactionId: string | null;
        withBankTransfer: boolean;
    }): Promise<Stripe.Invoice> {
        const { recordId, customerId, lines, surcharge, surchargeRate, yeeldTransactionId, withBankTransfer } = params;
        try {
            const invoice = await this.stripe.invoices.create({
                customer: customerId,
                collection_method: 'send_invoice',
                days_until_due: 0,
                auto_advance: false,
                metadata: StripeService.invoiceMetadata(recordId, yeeldTransactionId),
                payment_settings: {
                    payment_method_types: StripeService.paymentMethodTypes(withBankTransfer),
                    ...(withBankTransfer ? { payment_method_options: { customer_balance: StripeService.CUSTOMER_BALANCE_OPTIONS } } : {}),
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
     * Creates an unconfirmed PaymentIntent for the invoice total and attaches it to the invoice,
     * so the invoice is marked paid when the PaymentIntent succeeds. `saveForLater` keeps the
     * payment method for the scheduled subscription that follows a one-time setup fee.
     */
    async createAttachedPaymentIntent(
        invoice: Stripe.Invoice,
        recordId: string,
        yeeldTransactionId: string | null,
        options: { withBankTransfer: boolean; saveForLater: boolean },
    ): Promise<Stripe.PaymentIntent> {
        try {
            const paymentIntent = await this.stripe.paymentIntents.create({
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
            });

            await this.stripe.invoices.attachPayment(invoice.id, { payment_intent: paymentIntent.id });

            return paymentIntent;
        } catch (error) {
            throw new Error(`Failed to create payment intent: ${error.message}`);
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
     * Confirms a PaymentIntent with a ConfirmationToken from the Payment Element.
     * Stripe errors (e.g. card declines) are rethrown unchanged so callers can read `type`.
     */
    async confirmPaymentIntent(paymentIntentId: string, confirmationTokenId: string, returnUrl: string): Promise<Stripe.PaymentIntent> {
        return this.stripe.paymentIntents.confirm(paymentIntentId, {
            confirmation_token: confirmationTokenId,
            return_url: returnUrl,
        });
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