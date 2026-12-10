import { Injectable, Logger, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import Stripe from 'stripe';
import { StripeService, InvoiceLine } from '../services/stripe.service';
import { YeeldService, YeeldSurchargeResult } from '../services/yeeld.service';

export const SURCHARGE_UNAVAILABLE_MESSAGE =
	'We could not calculate the credit card surcharge right now. Please try again, or pay with a debit card, ACH or bank transfer.';

/** Zoho `Bypass_CC_Surcharge` (saved on the row as bypassCcSurcharge): "Yes" means this client is never surcharged. */
export function isSurchargeBypassed(record: { bypassCcSurcharge?: string | null } | null | undefined): boolean {
	return String(record?.bypassCcSurcharge ?? '').trim().toLowerCase() === 'yes';
}

export interface SurchargeQuote {
	baseAmount: number;
	surcharge: number;
	total: number;
	surchargeRate: number | null;
	yeeldTransactionId: string | null;
	/** Stripe payment method type of the ConfirmationToken (`card`, `us_bank_account`, ...); null for baseQuote. */
	paymentMethodType: string | null;
}

/**
 * What the customer pays today, by Zoho Invoice_Type:
 * - one_time: every invoiced item, on a one-time invoice (card, ACH or bank transfer)
 * - setup_then_subscription: the One-Time item only; the monthly subscription is scheduled after payment
 * - subscription: the first month of the subscription; renewals are never surcharged
 */
export type PaymentKind = 'one_time' | 'setup_then_subscription' | 'subscription';

export interface PaymentPlan {
	kind: PaymentKind;
	baseAmount: number;
	lines: InvoiceLine[];
	subscriptionItems: { price: string; quantity: number }[];
	/** Bank transfer cannot be saved for later charges, so only one-time payments offer it. */
	withBankTransfer: boolean;
	/** Keep the payment method for later charges (scheduled or recurring subscription). */
	saveForLater: boolean;
}

const ONE_TIME_INVOICE_TYPES = ['Only Placement Fee', 'Only Setup Fee', 'Retainer Fee'];
const SUBSCRIPTION_INVOICE_TYPE = 'Only Monthly Subscription';
const SETUP_THEN_SUBSCRIPTION_INVOICE_TYPE = 'Both One-Time and Subscription';

/**
 * Works out what a checkout record charges today and the credit card surcharge on it.
 * Only credit cards are surcharged; every other payment method gets 0 without calling Yeeld.
 */
@Injectable()
export class SurchargeService {
	private readonly logger = new Logger(SurchargeService.name);

	constructor(
		private readonly stripeService: StripeService,
		private readonly yeeldService: YeeldService,
	) { }

	static paymentKind(invoiceType: string | null): PaymentKind {
		if (ONE_TIME_INVOICE_TYPES.includes(invoiceType)) {
			return 'one_time';
		}
		if (invoiceType === SETUP_THEN_SUBSCRIPTION_INVOICE_TYPE) {
			return 'setup_then_subscription';
		}
		if (invoiceType === SUBSCRIPTION_INVOICE_TYPE) {
			return 'subscription';
		}
		throw new BadRequestException('Invalid Invoice Type');
	}

	/** Builds the plan from the checkout row and its invoice items (amounts in integer cents). */
	async plan(record: any): Promise<PaymentPlan> {
		const kind = SurchargeService.paymentKind(record.invoiceType);
		const items = SurchargeService.uniqueItems(record.invoiceItems ?? []);

		if (kind === 'subscription') {
			const subscriptionItems = items
				.filter((item) => item.stripePriceId)
				.map((item) => ({ price: item.stripePriceId as string, quantity: parseInt(item.quantity, 10) || 1 }));
			if (subscriptionItems.length === 0) {
				throw new BadRequestException('This checkout has no subscription items.');
			}
			let baseAmount = 0;
			for (const item of subscriptionItems) {
				baseAmount += (await this.stripeService.getPriceUnitAmount(item.price)) * item.quantity;
			}
			return { kind, baseAmount: SurchargeService.assertAmount(baseAmount, record), lines: [], subscriptionItems, withBankTransfer: false, saveForLater: true };
		}

		const charged = kind === 'one_time' ? items : items.filter((item) => item.frequency === 'One-Time').slice(0, 1);
		const lines = charged.map((item) => ({
			amount: Math.round(Number(item.amount) * 100),
			description: `${String(item.productName ?? '').toUpperCase()} (${item.productDescription ?? ''})`,
		}));
		if (lines.length === 0 || lines.some((line) => !Number.isFinite(line.amount) || line.amount <= 0)) {
			throw new Error(`Invalid invoice items for record ${record.zohoRecordId}`);
		}
		const baseAmount = lines.reduce((sum, line) => sum + line.amount, 0);
		return {
			kind,
			baseAmount: SurchargeService.assertAmount(baseAmount, record),
			lines,
			subscriptionItems: [],
			withBankTransfer: kind === 'one_time',
			saveForLater: kind === 'setup_then_subscription',
		};
	}

	async quote(record: any, plan: PaymentPlan, confirmationTokenId: string, yeeldTransactionId?: string): Promise<SurchargeQuote> {
		const baseAmount = plan.baseAmount;
		const token = await this.stripeService.retrieveConfirmationToken(confirmationTokenId);
		const preview = token.payment_method_preview;

		if (!this.isCreditCard(preview) || isSurchargeBypassed(record)) {
			if (isSurchargeBypassed(record) && this.isCreditCard(preview)) {
				this.logger.log(`Surcharge bypassed for record ${record.zohoRecordId} (Zoho Bypass_CC_Surcharge = Yes)`);
			}
			return { ...SurchargeService.baseQuote(plan), paymentMethodType: preview?.type ?? null };
		}

		const location = this.customerLocation(record, preview);
		let result: YeeldSurchargeResult;
		try {
			result = await this.yeeldService.calculateSurcharge({
				amount: baseAmount,
				cardBrand: preview.card.brand,
				cardFunding: preview.card.funding,
				issuerCountry: preview.card.country ?? undefined,
				...location,
				transactionId: yeeldTransactionId,
			});
		} catch (error) {
			this.logger.error(`Yeeld surcharge calculation failed for record ${record.zohoRecordId}: ${error.message}`);
			// 503 -> reported to Slack by the global filter; the frontend shows SURCHARGE_UNAVAILABLE_MESSAGE.
			throw new ServiceUnavailableException(SURCHARGE_UNAVAILABLE_MESSAGE);
		}

		this.logger.log(`Surcharge for record ${record.zohoRecordId}: ${result.surcharge} (rate ${result.rate})`);

		return {
			baseAmount,
			surcharge: result.surcharge,
			total: baseAmount + result.surcharge,
			surchargeRate: result.rate,
			yeeldTransactionId: result.transactionId,
			paymentMethodType: preview.type,
		};
	}

	/** Quote for methods that are never surcharged (ACH, bank transfer, debit): the base amount only. */
	static baseQuote(plan: PaymentPlan): SurchargeQuote {
		return { baseAmount: plan.baseAmount, surcharge: 0, total: plan.baseAmount, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: null };
	}

	/**
	 * Customer location for Yeeld. The Zoho Zip_Code (saved on the row) is the source of truth;
	 * Zoho clients are US, so it is sent with country US. The card's billing address is only a
	 * fallback for records that have no zip code in Zoho.
	 */
	private customerLocation(record: any, preview: Stripe.ConfirmationToken.PaymentMethodPreview): { country?: string; stateProvince?: string; postalCode?: string } {
		if (record.zipCode) {
			return { country: 'US', stateProvince: undefined, postalCode: record.zipCode };
		}
		const address = preview.billing_details?.address;
		return {
			country: address?.country ?? undefined,
			stateProvince: address?.state ?? undefined,
			postalCode: address?.postal_code ?? undefined,
		};
	}

	private isCreditCard(preview: Stripe.ConfirmationToken.PaymentMethodPreview): boolean {
		return preview?.type === 'card' && preview.card?.funding === 'credit';
	}

	/** Invoice items are upserted from Zoho on first load; keep one row per Zoho item id. */
	private static uniqueItems(items: any[]): any[] {
		const byId = new Map<string, any>();
		for (const item of items) {
			byId.set(item.invoiceItemId, item);
		}
		return [...byId.values()];
	}

	private static assertAmount(cents: number, record: any): number {
		if (!Number.isFinite(cents) || cents <= 0) {
			throw new Error(`Invalid payment amount for record ${record.zohoRecordId}`);
		}
		return cents;
	}
}
