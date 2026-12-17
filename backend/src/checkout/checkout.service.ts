import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import Stripe from 'stripe';
import { ZohoService } from '../services/zoho.service';
import { CheckoutRepository } from './checkout.repository';
import { StripeService, INVOICE_SOURCE_TAG } from 'src/services/stripe.service';
import { SendSlackMessageDto, PayDto, PrepareInvoiceDto, PaymentMethodChoice } from './dto';
import { ErrorInfo, SlackService } from 'src/common/slack.service';
import { SurchargeService, SurchargeQuote, PaymentPlan, isSurchargeBypassed } from './surcharge.service';

export interface PreparedInvoice {
    quote: SurchargeQuote;
    invoiceId: string;
}

/** Which per-method invoice a payment uses: card, or bank (ACH and bank transfer share one). */
type InvoiceSlot = 'card' | 'bank';

@Injectable()
export class CheckoutService {
    private readonly logger = new Logger(CheckoutService.name);

    constructor(
        private readonly zohoService: ZohoService,
        private readonly stripeService: StripeService,
        private readonly checkoutRepository: CheckoutRepository,
		private readonly slackService: SlackService,
        private readonly surchargeService: SurchargeService,
    ) { }

    async getRecords(): Promise<Record<string, any>> {
        return this.zohoService.getRecords();
    }

    async getRecordById(
        zohoRecord: Record<string, any>,
    ): Promise<Record<string, any>> {
        const checkoutData = {
            zohoRecordId: zohoRecord.ID,
            stripeCustomerId: zohoRecord.Stripe_Customer_ID || null,
            amount: zohoRecord.Total_Amount || null,
            subscriptionScheduledDays: zohoRecord.Subscription_Scheduled_Days || null,
            stripeInvoiceID: zohoRecord.Stripe_Invoice_ID || null,
            invoiceName: zohoRecord.Invoice_Name || null,
            paymentSource: zohoRecord.Payment_Source || null,
            paymentDate: zohoRecord.Payment_Date || null,
            stripePaymentId: zohoRecord.Stripe_Payment_ID || null,
            paymentStatus: zohoRecord.Payment_Status || null,
            crmPaymentRecordId: zohoRecord.CRM_Payment_Record_ID || null,
            invoiceType: zohoRecord.Invoice_Type || null,
            companyName: zohoRecord.Company_Name || null,
            customerEmail: zohoRecord.Customer_Email || null,
            deactivatedLink: zohoRecord.Deactivated_Link || null,
            microdepositUrl: zohoRecord.Microdeposit_URL || {},
            zipCode: CheckoutService.normalizeZipCode(zohoRecord.Zip_Code),
            bypassCcSurcharge: zohoRecord.Bypass_CC_Surcharge || null,
            zohoAddedTime: zohoRecord.Added_Time || null,
        };

        try {
            const savedCheckout = await this.checkoutRepository.upsertCheckout(checkoutData);

            if (savedCheckout) {
                for (const item of zohoRecord.Invoiced_Items || []) {
                    const itemData = {
                        zohoRecordId: checkoutData.zohoRecordId,
                        invoiceItemId: item.ID,
                        stripePriceId: item.Stripe_Price_ID || null,
                        stripeProductId: item.Stripe_Product_ID || null,
                        productName: item.Product_Name || null,
                        amount: item.Amount || null,
                        quantity: item.Quantity || null,
                        productDescription: item.Product_Description || null,
                        stripeDiscountId: item.Stripe_Discount_ID || null,
                        frequency: item.Frequency || null,
                        zcdisplayValue: item.zc_display_value || null,
                        checkoutClientId: savedCheckout.id,
                    };
                    await this.checkoutRepository.upsertCheckoutInvoiceItem(itemData);
                }

                this.logger.log(`Record ${zohoRecord.ID} saved/updated in the database with id: ${savedCheckout.id}`);

                return { ...zohoRecord, dbId: savedCheckout.id };
            } else {
                this.logger.error(`Failed to save/update record in database for ${zohoRecord.ID}`);
                return zohoRecord;
            }
        } catch (error) {
            this.logger.error(`Failed to save/update record in database: ${error.message}`);
            return zohoRecord;
        }
    }

    async getRecord(
        recordId: string,
    ): Promise<{ record: Record<string, any> }> {
        const zohoRecord = await this.zohoService.getRecordById(recordId);

        // The row (and its invoice items) is created from Zoho on the first visit. Later visits only refresh
        // the zip code and the surcharge bypass flag, so the due invoice and payment fields stored on the row are never overwritten.
        const existing = await this.checkoutRepository.getCheckoutWithItems(recordId);
        if (!existing || existing.invoiceItems.length === 0) {
            await this.getRecordById(zohoRecord);
        } else {
            await this.checkoutRepository.updateCheckout(recordId, {
                zipCode: CheckoutService.normalizeZipCode(zohoRecord.Zip_Code),
                bypassCcSurcharge: zohoRecord.Bypass_CC_Surcharge || null,
                zohoAddedTime: zohoRecord.Added_Time || null,
            });
        }

        // Computed from the fresh Zoho values (flag + Added_Time), not from the DB row. Note: a failed
        // updateCheckout above (existing clients) is not caught, so get-record throws before reaching here.
        const surchargeBypassed = isSurchargeBypassed({
            bypassCcSurcharge: zohoRecord.Bypass_CC_Surcharge || null,
            zohoAddedTime: zohoRecord.Added_Time || null,
        });

        // zipCode (normalized) is sent to Stripe by the frontend as the card billing ZIP instead of asking for it.
        return { record: { ...zohoRecord, zipCode: CheckoutService.normalizeZipCode(zohoRecord.Zip_Code), surchargeBypassed } };
    }

    /**
     * Creates (or keeps) the due invoice once the customer has chosen a payment method.
     * Card with a ConfirmationToken quotes the credit card surcharge. Card without a token (called when
     * the card screen opens, so the invoice can be downloaded before card entry) keeps the open card
     * invoice if there is one (it may already carry a surcharge from an earlier visit), otherwise it
     * prepares a card invoice at the base amount; entering a credit card later replaces it.
     * ACH and bank transfer are never surcharged and use the base amount.
     */
    async prepareInvoice(dto: PrepareInvoiceDto): Promise<PreparedInvoice> {
        return this.withRecordLock(dto.recordId, () => this.prepareInvoiceLocked(dto));
    }

    private async prepareInvoiceLocked(dto: PrepareInvoiceDto): Promise<PreparedInvoice> {
        const { recordId, method, confirmationTokenId } = dto;

        const record = await this.getPaymentRecord(recordId);
        CheckoutService.assertNotPaid(record);

        const plan = await this.surchargeService.plan(record);
        if (method === 'customer_balance' && !plan.withBankTransfer) {
            throw new BadRequestException('Bank transfer is not available for this payment.');
        }

        if (method === 'card' && !confirmationTokenId) {
            // The frontend uses this result only for invoiceId (to offer the download), never for the amount;
            // the amount is quoted again once the card is entered.
            const baseQuote = SurchargeService.baseQuote(plan);
            if (record.cardInvoiceId) {
                const cardInvoice = await this.stripeService.getInvoice(record.cardInvoiceId);
                if (cardInvoice.status === 'open' && cardInvoice.metadata?.source === INVOICE_SOURCE_TAG) {
                    const kept = CheckoutService.keptCardInvoiceQuote(record, plan, cardInvoice, baseQuote);
                    if (kept) {
                        // Left untouched: the final total is settled once the card is entered.
                        return { quote: kept, invoiceId: cardInvoice.id };
                    }
                }
            }
            const { invoice } = await this.ensureInvoice(record, plan, baseQuote, 'card');
            return { quote: baseQuote, invoiceId: invoice.id };
        }

        const quote = method === 'card'
            ? await this.surchargeService.quote(record, plan, confirmationTokenId, dto.yeeldTransactionId)
            : SurchargeService.baseQuote(plan);

        const { invoice } = await this.ensureInvoice(record, plan, quote, method === 'card' ? 'card' : 'bank');
        return { quote, invoiceId: invoice.id };
    }

    /**
     * Whether the open card invoice can still be offered before card entry, and the quote matching it.
     * It must be of the plan's kind (one-time invoice vs subscription first invoice). Kept when it is at the
     * base total, or (client not bypassed) when its non-surcharge lines add up to the current base amount and
     * only a credit card surcharge line was added on top. Otherwise null: the invoice is stale (bypass turned
     * on, items or prices changed) and gets replaced.
     */
    private static keptCardInvoiceQuote(
        record: any,
        plan: PaymentPlan,
        invoice: Stripe.Invoice,
        baseQuote: SurchargeQuote,
    ): SurchargeQuote | null {
        const sameKind = (StripeService.invoiceSubscriptionId(invoice) !== null) === (plan.kind === 'subscription');
        if (!sameKind) {
            return null;
        }
        if (invoice.amount_due === baseQuote.total) {
            return baseQuote;
        }
        const lines = invoice.lines?.data;
        if (!lines?.length || invoice.lines.has_more || isSurchargeBypassed(record)) {
            return null;
        }
        const isSurchargeLine = (line: Stripe.InvoiceLineItem) =>
            (line.description ?? '').startsWith(CheckoutService.SURCHARGE_LINE_PREFIX);
        const baseFee = lines.filter((line) => !isSurchargeLine(line)).reduce((sum, line) => sum + line.amount, 0);
        const surcharge = lines.filter(isSurchargeLine).reduce((sum, line) => sum + line.amount, 0);
        if (baseFee !== baseQuote.baseAmount || surcharge <= 0 || invoice.amount_due !== baseFee + surcharge) {
            return null;
        }
        return {
            baseAmount: baseFee,
            surcharge,
            total: invoice.amount_due,
            surchargeRate: record.surchargePercentage != null ? Number(record.surchargePercentage) : null,
            yeeldTransactionId: invoice.metadata?.yeeldTransactionId ?? null,
            paymentMethodType: 'card',
        };
    }

    /** Start of the surcharge line description on invoices from StripeService (surchargeDescription). */
    private static readonly SURCHARGE_LINE_PREFIX = 'Credit card surcharge';

    /**
     * Pays with a ConfirmationToken from the deferred Payment Element.
     * Recalculates the surcharge (it must match what the customer was shown), makes sure the due
     * invoice matches that total (ensureInvoice), then confirms the invoice's PaymentIntent:
     * our own one for one-time invoices (attached once it succeeds), Stripe's for the subscription's first invoice.
     */
    async pay(dto: PayDto): Promise<{ clientSecret: string; status: string }> {
        return this.withRecordLock(dto.recordId, () => this.payLocked(dto));
    }

    private async payLocked(dto: PayDto): Promise<{ clientSecret: string; status: string }> {
        const { recordId, confirmationTokenId, returnUrl } = dto;
        const record = await this.getPaymentRecord(recordId);
        CheckoutService.assertNotPaid(record);

        const plan = await this.surchargeService.plan(record);
        const quote = await this.surchargeService.quote(record, plan, confirmationTokenId, dto.yeeldTransactionId);
        if (quote.surcharge !== dto.expectedSurcharge) {
            throw new ConflictException('The payment amount changed. Please review the total and try again.');
        }

        const slot: InvoiceSlot = quote.paymentMethodType === 'card' ? 'card' : 'bank';
        const { invoice, paymentIntent: reusable } = await this.ensureInvoice(record, plan, quote, slot);
        let paymentIntent = reusable;
        if (!paymentIntent) {
            paymentIntent = plan.kind === 'subscription'
                ? await this.stripeService.getInvoicePaymentIntent(invoice.id)
                : await this.stripeService.createPaymentIntent(invoice, recordId, quote.yeeldTransactionId, quote.surcharge, plan);
        }
        if (!paymentIntent) {
            throw new Error(`Invoice ${invoice.id} for record ${recordId} has no payment to confirm`);
        }

        // Stored before confirming so the webhook can find the row by client_secret. The confirmed status is
        // left to the webhook (its handlers skip rows that already carry that status); a second /pay is
        // still refused because ensureInvoice sees the PaymentIntent processing or succeeded.
        await this.checkoutRepository.updateCheckout(recordId, {
            clientSecret: paymentIntent.client_secret,
            stripePaymentId: paymentIntent.id,
            errorMessage: null,
        });

        try {
            // Only our own one-time PaymentIntent carries the surcharge field (see StripeService.createPaymentIntent).
            const surcharged = plan.kind !== 'subscription' && quote.surcharge > 0;
            const confirmed = await this.stripeService.confirmPaymentIntent(paymentIntent.id, confirmationTokenId, returnUrl, surcharged);
            this.logger.log(`Payment ${confirmed.id} for record ${recordId}: ${confirmed.status}`);
            if (confirmed.status === 'succeeded' && plan.kind !== 'subscription') {
                // Our PaymentIntent is attached only once it has succeeded (Stripe's surcharge field is not available
                // on invoice payments). The webhook attaches it too, for payments that succeed later (ACH, 3DS).
                await this.stripeService.attachPaidPaymentIntent(invoice.id, confirmed.id);
            }
            if (['succeeded', 'processing'].includes(confirmed.status)) {
                // The invoice kept for the other method is no longer needed once this one is being paid.
                await this.stripeService.voidUnusedInvoices(await this.checkoutRepository.getCheckoutByZohoRecordId(recordId), invoice.id);
            }
            return { clientSecret: confirmed.client_secret, status: confirmed.status };
        } catch (error) {
            if (error?.type === 'StripeCardError') {
                throw new BadRequestException(error.message);
            }
            throw error;
        }
    }

    private async getPaymentRecord(recordId: string): Promise<any> {
        const record = await this.checkoutRepository.getCheckoutWithItems(recordId);
        if (!record) {
            throw new NotFoundException(`Record with ID ${recordId} not found`);
        }
        return record;
    }

    /**
     * Zoho Zip_Code as a string. A numeric Zoho field drops leading zeros (02134 -> 2134),
     * so all-digit values shorter than 5 are padded back to 5 digits.
     */
    private static normalizeZipCode(value: unknown): string | null {
        if (value === undefined || value === null) {
            return null;
        }
        const zip = String(value).trim();
        if (!zip) {
            return null;
        }
        return /^\d{1,4}$/.test(zip) ? zip.padStart(5, '0') : zip;
    }

    private readonly recordLocks = new Map<string, Promise<unknown>>();

    /**
     * Runs prepare-invoice / pay for one record one at a time, so two requests (double click, two tabs)
     * cannot both void the current invoice and each create a new one. In-process only: with several
     * backend instances a DB-level lock would be needed.
     */
    private async withRecordLock<T>(recordId: string, task: () => Promise<T>): Promise<T> {
        const previous = this.recordLocks.get(recordId) ?? Promise.resolve();
        const run = previous.then(task);
        const tail = run.catch(() => undefined);
        this.recordLocks.set(recordId, tail);
        try {
            return await run;
        } finally {
            if (this.recordLocks.get(recordId) === tail) {
                this.recordLocks.delete(recordId);
            }
        }
    }

    private static assertNotPaid(record: any): void {
        if (record && CheckoutService.BLOCKING_PAYMENT_STATUSES.includes(record.paymentStatus)) {
            throw new BadRequestException(CheckoutService.ALREADY_PAID_MESSAGE);
        }
    }

    /** A payment the customer already started (paid, in flight, or waiting on ACH microdeposits). */
    private static isPaymentStarted(paymentIntent: Stripe.PaymentIntent | null): boolean {
        if (!paymentIntent) {
            return false;
        }
        return ['processing', 'succeeded'].includes(paymentIntent.status)
            || (paymentIntent.status === 'requires_action' && paymentIntent.next_action?.type === 'verify_with_microdeposits');
    }

    /**
     * Makes sure the record has an open invoice for quote.total and makes it the active one (`stripeInvoiceID`,
     * the invoice pay and the webhook use).
     * Each method keeps its own invoice: `cardInvoiceId` for card, `bankInvoiceId` for ACH and bank transfer.
     * Switching method does not discard the other method's invoice, so going back to card offers the same card
     * invoice again (same number), also after a reload. A tagged open invoice of the same kind with the same
     * total is reused, so a debit card and ACH share one. This method's previous invoice is discarded only when
     * its total changed (e.g. credit card -> debit card); the other method's invoice is discarded once a payment
     * goes through (StripeService.voidUnusedInvoices). Discarding cancels our PaymentIntent and voids the
     * invoice, or cancels the unpaid subscription (which voids its first invoice).
     * Returns the invoice and our PaymentIntent on it (one-time invoices) when it can still be confirmed.
     */
    private async ensureInvoice(
        record: any,
        plan: PaymentPlan,
        quote: SurchargeQuote,
        slot: InvoiceSlot,
    ): Promise<{ invoice: Stripe.Invoice; paymentIntent: Stripe.PaymentIntent | null }> {
        const recordId = record.zohoRecordId;
        const surchargeAmount = quote.surcharge / 100;
        const slotField = slot === 'card' ? 'cardInvoiceId' : 'bankInvoiceId';
        const otherField = slot === 'card' ? 'bankInvoiceId' : 'cardInvoiceId';

        // In order of preference: this method's invoice, the other method's (same total, e.g. debit card and ACH),
        // then the active invoice of a row from before per-method invoices.
        const candidateIds: string[] = [...new Set<string>([record[slotField], record[otherField], record.stripeInvoiceID].filter(Boolean))];
        const openInvoices: Stripe.Invoice[] = [];
        let invoice: Stripe.Invoice | null = null;
        for (const id of candidateIds) {
            const candidate = await this.stripeService.getInvoice(id);
            if (candidate.status === 'paid') {
                throw new BadRequestException(CheckoutService.ALREADY_PAID_MESSAGE);
            }
            if (candidate.status !== 'open') {
                continue;
            }
            openInvoices.push(candidate);
            const sameKind = (StripeService.invoiceSubscriptionId(candidate) !== null) === (plan.kind === 'subscription');
            if (!invoice && candidate.metadata?.source === INVOICE_SOURCE_TAG && sameKind && candidate.amount_due === quote.total) {
                invoice = candidate;
            }
        }

        const paymentIntent = record.stripePaymentId
            ? await this.stripeService.retrievePaymentIntent(record.stripePaymentId)
            : record.stripeInvoiceID ? await this.stripeService.getInvoicePaymentIntent(record.stripeInvoiceID) : null;
        if (CheckoutService.isPaymentStarted(paymentIntent)) {
            throw new BadRequestException(CheckoutService.ALREADY_PAID_MESSAGE);
        }

        // Only our own PaymentIntents (one-time invoices, metadata.invoiceId) can be reused or cancelled. A subscription invoice's
        // PaymentIntent is Stripe's: pay reads it from the invoice again, and cancelling the subscription cancels it.
        // An invoice-owned PaymentIntent of the old one-time flow is neither: voiding the invoice cancels it.
        const ourPaymentIntent = paymentIntent?.metadata?.invoiceId
            && CheckoutService.REUSABLE_PAYMENT_INTENT_STATUSES.includes(paymentIntent.status)
            ? paymentIntent
            : null;
        const reusable = invoice && ourPaymentIntent?.metadata.invoiceId === invoice.id ? ourPaymentIntent : null;
        if (ourPaymentIntent && !reusable) {
            // A new PaymentIntent is created for the active invoice at pay time; the unused one is cancelled
            // even when its invoice is kept for the other method.
            await this.stripeService.cancelPaymentIntent(ourPaymentIntent.id);
        }

        // Kept: the invoice used now and the other method's invoice. Anything else open is replaced.
        const keep = new Set([invoice?.id, record[otherField]].filter(Boolean));
        for (const stale of openInvoices.filter((open) => !keep.has(open.id))) {
            await this.stripeService.discardUnpaidInvoice(stale);
            this.logger.log(`Discarded invoice ${stale.id} for record ${recordId}: total changed or not from this flow`);
        }

        let subscriptionId = invoice ? StripeService.invoiceSubscriptionId(invoice) : null;
        if (!invoice) {
            const customerId = record.stripeCustomerId;
            if (plan.kind === 'subscription') {
                const created = await this.stripeService.createSurchargedSubscription({
                    recordId,
                    customerId,
                    items: plan.subscriptionItems,
                    surcharge: quote.surcharge,
                    surchargeRate: quote.surchargeRate,
                    yeeldTransactionId: quote.yeeldTransactionId,
                });
                invoice = created.invoice;
                subscriptionId = created.subscription.id;
            } else {
                invoice = await this.stripeService.createSurchargedInvoice({
                    recordId,
                    customerId,
                    lines: plan.lines,
                    surcharge: quote.surcharge,
                    surchargeRate: quote.surchargeRate,
                    yeeldTransactionId: quote.yeeldTransactionId,
                    surchargeDisclosure: !isSurchargeBypassed(record),
                });
            }
            this.logger.log(`Created due invoice ${invoice.id} for record ${recordId} (${plan.kind}, total ${quote.total})`);
        }

        await this.checkoutRepository.updateCheckout(recordId, {
            stripeInvoiceID: invoice.id,
            [slotField]: invoice.id,
            stripeSubscriptionId: subscriptionId,
            yeeldTransactionId: quote.yeeldTransactionId,
            surchargeAmount,
            surchargePercentage: quote.surchargeRate,
            hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
            ...(reusable ? {} : { clientSecret: null, stripePaymentId: null, paymentStatus: null, errorMessage: null }),
        });
        return { invoice, paymentIntent: reusable };
    }

    private static readonly ALREADY_PAID_MESSAGE = 'A payment for this checkout is already in progress or completed.';
    private static readonly BLOCKING_PAYMENT_STATUSES = ['succeeded', 'processing', 'requires_action'];
    private static readonly REUSABLE_PAYMENT_INTENT_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

    async downloadInvoice(recordId: string): Promise<string> {
        this.logger.log(`Downloading invoice for record: ${recordId}`);

        try {
            const stripePaymentRecord = await this.checkoutRepository.getCheckoutByZohoRecordId(recordId);
            if (!stripePaymentRecord?.stripeInvoiceID) {
                throw new NotFoundException('No receipt is available yet.');
            }
            // The hosted invoice page also takes payments, so its link is handed out only once the invoice
            // is paid; customers pay through our own payment page only.
            const invoice = await this.stripeService.getInvoice(stripePaymentRecord.stripeInvoiceID);
            if (invoice.status !== 'paid') {
                throw new NotFoundException('Your receipt will be available once the payment has completed.');
            }
            return invoice.hosted_invoice_url;
        } catch (error) {
            this.logger.error(`Failed to download invoice for record ${recordId}: ${error.message}`);
            throw error;
        }
    }

    /**
     * PDF link of the due invoice: the one kept for `method` (card, or ACH/bank transfer), or the active
     * invoice when no method is given.
     */
    async downloadDueInvoice(recordId: string, method?: PaymentMethodChoice): Promise<string> {
        this.logger.log(`Downloading due invoice for record: ${recordId}${method ? ` (${method})` : ''}`);

        try {
            const stripePaymentRecord = await this.checkoutRepository.getCheckoutByZohoRecordId(recordId);
            const invoiceId = CheckoutService.dueInvoiceId(stripePaymentRecord, method);

            if (!invoiceId) {
                // The due invoice is created once the customer picks a payment method (prepare-invoice).
                throw new NotFoundException('Choose a payment method to get your invoice.');
            }

            const invoice = await this.stripeService.getInvoice(invoiceId);
            if (!invoice) {
                throw new Error(`No Stripe payment record found for record ID ${recordId}`);
            }
            // A voided invoice (method switched, or voided in the Dashboard) is never handed out;
            // choosing a payment method again prepares a new one.
            if (invoice.status === 'void') {
                throw new NotFoundException('Choose a payment method to get your invoice.');
            }
            return invoice.invoice_pdf || '';
        } catch (error) {
            this.logger.error(`Failed to download due invoice for record ${recordId}: ${error.message}`);
            throw error;
        }
    }

    /**
     * Which methods already have a due invoice to download (open, not voided), so the payment page can
     * offer the kept card invoice again after the customer switched method or reloaded.
     */
    async getDueInvoices(recordId: string): Promise<{ card: boolean; bank: boolean }> {
        const record = await this.checkoutRepository.getCheckoutByZohoRecordId(recordId);
        const isOpen = async (invoiceId: string | null | undefined) =>
            invoiceId ? (await this.stripeService.getInvoice(invoiceId)).status === 'open' : false;
        const [card, bank] = await Promise.all([isOpen(record?.cardInvoiceId), isOpen(record?.bankInvoiceId)]);
        return { card, bank };
    }

    private static dueInvoiceId(record: any, method?: PaymentMethodChoice): string | null {
        if (!record) {
            return null;
        }
        if (!method) {
            return record.stripeInvoiceID ?? null;
        }
        return (method === 'card' ? record.cardInvoiceId : record.bankInvoiceId) ?? null;
    }

    async checkPaymentStatus(recordId: string): Promise<{ status: string }> {
        this.logger.log(`Checking payment status for recordId: ${recordId}`);

        try {
            const paymentRecord = await this.checkoutRepository.getStripePaymentRecord(recordId);

            if (!paymentRecord) {
                throw new Error(`Payment intent with ID ${recordId} not found`);
            }

            return {
                status: paymentRecord.paymentStatus
            };
        } catch (error) {
            this.logger.error(`Failed to check payment status for recordId ${recordId}: ${error.message}`);
            throw error;
        }
    }

    async sendSlackMessage(slackMessageDto: SendSlackMessageDto): Promise<void> {
		try {
			if (slackMessageDto.message && !slackMessageDto.errorMessage) {
				await this.slackService.sendMessage(slackMessageDto.message);
				this.logger.log('Simple Slack message sent successfully');
			} else if (slackMessageDto.errorMessage || slackMessageDto.errorType) {
				const errorInfo: ErrorInfo = {
					errorMessage: slackMessageDto.errorMessage || 'Frontend Error',
					statusCode: this.getStatusCodeFromErrorType(slackMessageDto.errorType),
					endpoint: slackMessageDto.page || 'Frontend',
					method: slackMessageDto.userAction || 'USER_ACTION',
					stackTrace: slackMessageDto.errorStack,
					timestamp: new Date().toISOString(),
					recordId: slackMessageDto.recordId,
				};

				await this.slackService.sendFrontendErrorAlert(errorInfo, {
					component: slackMessageDto.component,
					page: slackMessageDto.page,
					userAction: slackMessageDto.userAction,
					browserInfo: slackMessageDto.browserInfo,
					errorType: slackMessageDto.errorType,
					severity: slackMessageDto.severity,
					additionalContext: slackMessageDto.additionalContext,
				});
				
				this.logger.log('Frontend error alert sent to Slack successfully');
			} else {
				await this.slackService.sendMessage('Empty notification from frontend');
				this.logger.log('Fallback Slack message sent successfully');
			}
		} catch (error) {
			this.logger.error(`Failed to send Slack message: ${error.message}`);
			throw error;
		}
	}

	private getStatusCodeFromErrorType(errorType?: string): number {
		switch (errorType) {
			case 'javascript':
				return 500;
			case 'api':
				return 502;
			case 'network':
				return 503;
			case 'validation':
				return 400;
			case 'general':
			default:
				return 500;
		}
	}
}
