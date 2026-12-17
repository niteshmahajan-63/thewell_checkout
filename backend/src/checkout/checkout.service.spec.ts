import { BadRequestException } from '@nestjs/common';
import { CheckoutService } from './checkout.service';
import { INVOICE_SOURCE_TAG } from '../services/stripe.service';

describe('CheckoutService.prepareInvoice', () => {
	const recordId = 'rec_1';
	const newLink = '14-Dec-2026 00:27:12';

	// Base amount $100.00 and no surcharge; card with a ConfirmationToken gets a $3.00 surcharge.
	const baseQuote = { baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: null };
	const cardQuote = { baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'yt_1', paymentMethodType: 'card' };

	const oneTimePlan = {
		kind: 'one_time',
		baseAmount: 10000,
		lines: [{ amount: 10000, description: 'SETUP (Engagement)' }],
		subscriptionItems: [],
		withBankTransfer: true,
		saveForLater: false,
	};
	const subscriptionPlan = {
		kind: 'subscription',
		baseAmount: 10000,
		lines: [],
		subscriptionItems: [{ price: 'price_1', quantity: 1 }],
		withBankTransfer: false,
		saveForLater: true,
	};

	const baseLine = (amount = 10000) => ({ description: 'SETUP (Engagement)', amount });
	const surchargeLine = (amount = 300) => ({ description: 'Credit card surcharge (3%)', amount });

	const openTaggedInvoice = (id: string, amountDue: number, lines: any[], extra: Record<string, any> = {}) => ({
		id,
		status: 'open',
		amount_due: amountDue,
		lines: { data: lines, has_more: false },
		metadata: { source: INVOICE_SOURCE_TAG },
		hosted_invoice_url: `https://invoice.test/${id}`,
		...extra,
	});

	// A subscription invoice (API basil: parent.subscription_details) with the same tag.
	const subscriptionInvoice = (id: string, amountDue: number, lines: any[]) =>
		openTaggedInvoice(id, amountDue, lines, { parent: { subscription_details: { subscription: 'sub_1' } } });

	const baseRecord = (overrides: Record<string, any> = {}) => ({
		zohoRecordId: recordId,
		stripeCustomerId: 'cus_1',
		invoiceType: 'Only Setup Fee',
		invoiceItems: [],
		paymentStatus: null,
		cardInvoiceId: null,
		bankInvoiceId: null,
		stripeInvoiceID: null,
		stripePaymentId: null,
		bypassCcSurcharge: 'No',
		zohoAddedTime: newLink,
		surchargePercentage: null,
		...overrides,
	});

	const build = ({ record = baseRecord(), invoices = {}, plan = oneTimePlan as any }: {
		record?: any;
		invoices?: Record<string, any>;
		plan?: any;
	} = {}) => {
		const checkoutRepository = {
			getCheckoutWithItems: jest.fn().mockResolvedValue(record),
			getCheckoutByZohoRecordId: jest.fn().mockResolvedValue(record),
			updateCheckout: jest.fn().mockResolvedValue(undefined),
		};
		const stripeService = {
			getInvoice: jest.fn(async (id: string) => {
				if (!(id in invoices)) {
					throw new Error(`unexpected getInvoice(${id})`);
				}
				return invoices[id];
			}),
			createSurchargedInvoice: jest.fn().mockResolvedValue({
				id: 'in_new',
				status: 'open',
				amount_due: 10000,
				lines: { data: [baseLine()] },
				hosted_invoice_url: 'https://invoice.test/in_new',
			}),
			createSurchargedSubscription: jest.fn().mockResolvedValue({
				invoice: {
					id: 'in_sub_new',
					status: 'open',
					amount_due: 10000,
					parent: { subscription_details: { subscription: 'sub_new' } },
					hosted_invoice_url: 'https://invoice.test/in_sub_new',
				},
				subscription: { id: 'sub_new' },
			}),
			discardUnpaidInvoice: jest.fn().mockResolvedValue(undefined),
			cancelPaymentIntent: jest.fn().mockResolvedValue(undefined),
			retrievePaymentIntent: jest.fn().mockResolvedValue(null),
			getInvoicePaymentIntent: jest.fn().mockResolvedValue(null),
		};
		const surchargeService = {
			plan: jest.fn().mockResolvedValue(plan),
			quote: jest.fn().mockResolvedValue(cardQuote),
		};
		const service = new CheckoutService(
			{} as any,
			stripeService as any,
			checkoutRepository as any,
			{} as any,
			surchargeService as any,
		);
		return { service, checkoutRepository, stripeService, surchargeService };
	};

	describe('card without a ConfirmationToken', () => {
		it('creates a base invoice when the record has no card invoice yet', async () => {
			const { service, stripeService, surchargeService, checkoutRepository } = build();

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(stripeService.getInvoice).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({
				recordId,
				customerId: 'cus_1',
				lines: oneTimePlan.lines,
				surcharge: 0,
				surchargeRate: null,
				yeeldTransactionId: null,
				surchargeDisclosure: true,
			}));
			expect(checkoutRepository.updateCheckout).toHaveBeenCalledWith(
				recordId,
				expect.objectContaining({ cardInvoiceId: 'in_new', stripeInvoiceID: 'in_new', surchargeAmount: 0 }),
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('keeps an open base invoice tagged by this flow, without creating or voiding anything', async () => {
			const invoice = openTaggedInvoice('in_card', 10000, [baseLine()]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.discardUnpaidInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_card' });
		});

		it('keeps an open surcharged invoice and returns a quote that matches it', async () => {
			const invoice = openTaggedInvoice('in_card', 10300, [baseLine(), surchargeLine()], {
				metadata: { source: INVOICE_SOURCE_TAG, yeeldTransactionId: 'yt_1' },
			});
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card', surchargePercentage: '3' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.discardUnpaidInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({
				quote: { baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'yt_1', paymentMethodType: 'card' },
				invoiceId: 'in_card',
			});
		});

		it('replaces a surcharged invoice when the client is bypassed', async () => {
			const invoice = openTaggedInvoice('in_card', 10300, [baseLine(), surchargeLine()]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card', bypassCcSurcharge: 'Yes' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.discardUnpaidInvoice).toHaveBeenCalledWith(invoice);
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({
				surcharge: 0,
				surchargeDisclosure: false,
			}));
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('replaces an open invoice when the base amount changed', async () => {
			const invoice = openTaggedInvoice('in_card', 9000, [baseLine(9000)]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.discardUnpaidInvoice).toHaveBeenCalledWith(invoice);
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({ surcharge: 0 }));
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('replaces a subscription invoice when the plan is one-time', async () => {
			const invoice = subscriptionInvoice('in_card', 10000, [baseLine()]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
				plan: oneTimePlan,
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.discardUnpaidInvoice).toHaveBeenCalledWith(invoice);
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({ surcharge: 0 }));
			expect(stripeService.createSurchargedSubscription).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('replaces a one-time invoice when the plan is a subscription', async () => {
			const invoice = openTaggedInvoice('in_card', 10000, [baseLine()]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
				plan: subscriptionPlan,
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.discardUnpaidInvoice).toHaveBeenCalledWith(invoice);
			expect(stripeService.createSurchargedSubscription).toHaveBeenCalledWith(expect.objectContaining({
				recordId,
				customerId: 'cus_1',
				items: subscriptionPlan.subscriptionItems,
				surcharge: 0,
			}));
			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_sub_new' });
		});

		it('keeps an open subscription invoice when the plan is a subscription', async () => {
			const invoice = subscriptionInvoice('in_sub', 10000, [baseLine()]);
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_sub' }),
				invoices: { in_sub: invoice },
				plan: subscriptionPlan,
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedSubscription).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.discardUnpaidInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_sub' });
		});

		it('does not keep a surcharged invoice when lines.has_more is set', async () => {
			const invoice = openTaggedInvoice('in_card', 10300, [baseLine(), surchargeLine()], {
				lines: { data: [baseLine(), surchargeLine()], has_more: true },
			});
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.discardUnpaidInvoice).toHaveBeenCalledWith(invoice);
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({ surcharge: 0 }));
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('keeps a base-total invoice even when lines.has_more is set (amount_due is the total)', async () => {
			const invoice = openTaggedInvoice('in_card', 10000, [baseLine()], {
				lines: { data: [baseLine()], has_more: true },
			});
			const { service, stripeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card' }),
				invoices: { in_card: invoice },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.discardUnpaidInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_card' });
		});

		it.each(['succeeded', 'processing'])('throws and touches no invoice when the row payment status is %s', async (paymentStatus) => {
			const invoice = openTaggedInvoice('in_card', 10000, [baseLine()]);
			const { service, stripeService, surchargeService } = build({
				record: baseRecord({ cardInvoiceId: 'in_card', paymentStatus }),
				invoices: { in_card: invoice },
			});

			await expect(service.prepareInvoice({ recordId, method: 'card' })).rejects.toBeInstanceOf(BadRequestException);

			expect(stripeService.getInvoice).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.discardUnpaidInvoice).not.toHaveBeenCalled();
			expect(surchargeService.quote).not.toHaveBeenCalled();
		});
	});

	describe('card with a ConfirmationToken', () => {
		it('quotes the credit card surcharge and creates the surcharged invoice', async () => {
			const { service, stripeService, surchargeService } = build();

			const result = await service.prepareInvoice({
				recordId,
				method: 'card',
				confirmationTokenId: 'ctok_1',
				yeeldTransactionId: 'yt_1',
			});

			expect(surchargeService.quote).toHaveBeenCalledWith(
				expect.objectContaining({ zohoRecordId: recordId }),
				oneTimePlan,
				'ctok_1',
				'yt_1',
			);
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({
				surcharge: 300,
				surchargeRate: 3,
				yeeldTransactionId: 'yt_1',
				surchargeDisclosure: true,
			}));
			expect(result).toEqual({ quote: cardQuote, invoiceId: 'in_new' });
		});
	});

	describe('ACH (us_bank_account)', () => {
		it('uses the base amount and never calls quote', async () => {
			const { service, stripeService, surchargeService, checkoutRepository } = build();

			const result = await service.prepareInvoice({ recordId, method: 'us_bank_account' });

			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(expect.objectContaining({
				surcharge: 0,
				surchargeRate: null,
				yeeldTransactionId: null,
			}));
			expect(checkoutRepository.updateCheckout).toHaveBeenCalledWith(
				recordId,
				expect.objectContaining({ bankInvoiceId: 'in_new', stripeInvoiceID: 'in_new' }),
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});
	});
});
