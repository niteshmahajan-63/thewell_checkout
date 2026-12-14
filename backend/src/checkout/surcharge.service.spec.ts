import { SurchargeService, isSurchargeBypassed, isOldLink, parseZohoDateTime } from './surcharge.service';

describe('SurchargeService bypass (Zoho Bypass_CC_Surcharge)', () => {
	const creditCardToken = {
		payment_method_preview: {
			type: 'card',
			card: { brand: 'visa', funding: 'credit', country: 'US' },
			billing_details: { address: {} },
		},
	};
	const plan = { baseAmount: 10000 } as any;

	const build = () => {
		const stripeService = { retrieveConfirmationToken: jest.fn().mockResolvedValue(creditCardToken) };
		const yeeldService = { calculateSurcharge: jest.fn().mockResolvedValue({ surcharge: 300, rate: 3, transactionId: 'yt_1' }) };
		const service = new SurchargeService(stripeService as any, yeeldService as any);
		return { service, yeeldService };
	};

	it('surcharges a credit card when Bypass_CC_Surcharge is No', async () => {
		const { service, yeeldService } = build();
		const quote = await service.quote({ zohoRecordId: 'rec', zipCode: '89104', bypassCcSurcharge: 'No' }, plan, 'ctoken');
		expect(yeeldService.calculateSurcharge).toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 300, total: 10300, yeeldTransactionId: 'yt_1' });
	});

	it('does not surcharge a credit card or call Yeeld when Bypass_CC_Surcharge is Yes', async () => {
		const { service, yeeldService } = build();
		const quote = await service.quote({ zohoRecordId: 'rec', zipCode: '89104', bypassCcSurcharge: 'Yes' }, plan, 'ctoken');
		expect(yeeldService.calculateSurcharge).not.toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: 'card' });
	});

	it('reads the flag case-insensitively and treats a missing value as No', () => {
		expect(isSurchargeBypassed({ bypassCcSurcharge: ' yes ' })).toBe(true);
		expect(isSurchargeBypassed({ bypassCcSurcharge: 'No' })).toBe(false);
		expect(isSurchargeBypassed({ bypassCcSurcharge: null })).toBe(false);
		expect(isSurchargeBypassed(undefined)).toBe(false);
	});

	it('does not surcharge a credit card or call Yeeld for an old link (Added_Time before the cutoff)', async () => {
		const { service, yeeldService } = build();
		const quote = await service.quote({ zohoRecordId: 'rec', zipCode: '89104', bypassCcSurcharge: 'No', zohoAddedTime: '13-Dec-2026 23:59:59' }, plan, 'ctoken');
		expect(yeeldService.calculateSurcharge).not.toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: 'card' });
	});

	it('surcharges a credit card for a new link with no bypass flag', async () => {
		const { service, yeeldService } = build();
		const quote = await service.quote({ zohoRecordId: 'rec', zipCode: '89104', bypassCcSurcharge: null, zohoAddedTime: '14-Dec-2026 00:27:12' }, plan, 'ctoken');
		expect(yeeldService.calculateSurcharge).toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 300, total: 10300, yeeldTransactionId: 'yt_1' });
	});
});

describe('parseZohoDateTime', () => {
	it('converts the Zoho Added_Time format to a sortable string', () => {
		expect(parseZohoDateTime('14-Dec-2026 00:27:12')).toBe('2026-12-14 00:27:12');
	});

	it('pads a 1-digit day and hour', () => {
		expect(parseZohoDateTime('5-Dec-2026 9:05:00')).toBe('2026-12-05 09:05:00');
	});

	it('tolerates surrounding and extra whitespace', () => {
		expect(parseZohoDateTime('  14-Dec-2026 00:27:12  ')).toBe('2026-12-14 00:27:12');
		expect(parseZohoDateTime('14-Dec-2026    00:27:12')).toBe('2026-12-14 00:27:12');
	});

	it('returns null for other formats and missing values', () => {
		expect(parseZohoDateTime('2026-12-14')).toBeNull();
		expect(parseZohoDateTime('')).toBeNull();
		expect(parseZohoDateTime(null)).toBeNull();
		expect(parseZohoDateTime(undefined)).toBeNull();
		expect(parseZohoDateTime('14-Dec-2026 12:27:12 AM')).toBeNull();
	});
});

describe('isOldLink', () => {
	it('is true just before the cutoff', () => {
		expect(isOldLink({ zohoAddedTime: '13-Dec-2026 23:59:59' })).toBe(true);
	});

	it('is false at and after the cutoff', () => {
		expect(isOldLink({ zohoAddedTime: '14-Dec-2026 00:00:00' })).toBe(false);
		expect(isOldLink({ zohoAddedTime: '14-Dec-2026 00:27:12' })).toBe(false);
	});

	it('is false (surcharge applies) when Added_Time is missing or unparseable', () => {
		expect(isOldLink({ zohoAddedTime: null })).toBe(false);
		expect(isOldLink({})).toBe(false);
		expect(isOldLink(null)).toBe(false);
		expect(isOldLink(undefined)).toBe(false);
		expect(isOldLink({ zohoAddedTime: 'garbage' })).toBe(false);
	});
});

describe('isSurchargeBypassed (flag or old link)', () => {
	const newLink = '14-Dec-2026 00:27:12';

	it('bypasses an old link even when the flag is No', () => {
		expect(isSurchargeBypassed({ bypassCcSurcharge: 'No', zohoAddedTime: '13-Dec-2026 10:00:00' })).toBe(true);
	});

	it('bypasses a new link when the flag is Yes', () => {
		expect(isSurchargeBypassed({ bypassCcSurcharge: 'Yes', zohoAddedTime: newLink })).toBe(true);
	});

	it('does not bypass a new link without the flag', () => {
		expect(isSurchargeBypassed({ bypassCcSurcharge: null, zohoAddedTime: newLink })).toBe(false);
		expect(isSurchargeBypassed({ bypassCcSurcharge: '', zohoAddedTime: newLink })).toBe(false);
		expect(isSurchargeBypassed({ bypassCcSurcharge: '   ', zohoAddedTime: newLink })).toBe(false);
		expect(isSurchargeBypassed({ bypassCcSurcharge: undefined, zohoAddedTime: newLink })).toBe(false);
	});
});
