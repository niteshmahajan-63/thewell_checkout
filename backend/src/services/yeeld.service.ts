import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { firstValueFrom } from 'rxjs';

export interface YeeldSurchargeInput {
	amount: number;
	cardBrand?: string;
	cardFunding?: string;
	country?: string;
	stateProvince?: string;
	postalCode?: string;
	issuerCountry?: string;
	transactionId?: string;
}

export interface YeeldSurchargeResult {
	surcharge: number;
	transactionId: string;
	rate: number | null;
}

const DEFAULT_YEELD_API_URL = 'https://api.theyeeld.com';
const TIMEOUT_MS = 10000;

/**
 * Client for the Yeeld surcharging API (https://docs.theyeeld.com/api-reference/surcharging).
 * Only card and location fields are sent; no customer or internal identifiers.
 */
@Injectable()
export class YeeldService {
	private readonly logger = new Logger(YeeldService.name);
	private readonly apiKey: string;
	private readonly baseUrl: string;

	constructor(private readonly httpService: HttpService) {
		this.apiKey = process.env.YEELD_API_KEY;
		this.baseUrl = (process.env.YEELD_API_URL || DEFAULT_YEELD_API_URL).replace(/\/+$/, '');
	}

	async calculateSurcharge(input: YeeldSurchargeInput): Promise<YeeldSurchargeResult> {
		const body: Record<string, unknown> = {
			currency: 'usd',
			vendor: 'stripe',
			paymentMethodType: 'card',
		};
		for (const [key, value] of Object.entries(input)) {
			if (value !== undefined && value !== null && value !== '') {
				body[key] = value;
			}
		}

		const data = await this.post('/api/v1/surcharge/', body, 'calculate surcharge');

		if (data?.calculationError) {
			throw new Error(`Yeeld surcharge calculation error: ${data.calculationError.type} - ${data.calculationError.message}`);
		}
		// Stripe only accepts whole cents, so anything else is treated as an invalid response.
		if (!Number.isInteger(data?.surcharge) || data.surcharge < 0 || !data?.transactionId) {
			throw new Error('Yeeld surcharge calculation returned an invalid response');
		}

		const rate = data.details?.surchargePercentageRate;

		return {
			surcharge: data.surcharge,
			transactionId: data.transactionId,
			// Display only (invoice line and review screen); rounded so float noise never shows.
			rate: typeof rate === 'number' ? Math.round(rate * 100) / 100 : null,
		};
	}

	/**
	 * Records the captured total (including surcharge) for a calculation.
	 * Yeeld requires this for every successful payment that used a calculation.
	 */
	async capture(transactionId: string, amount: number): Promise<void> {
		await this.post(`/api/v1/surcharge/${encodeURIComponent(transactionId)}/capture`, { amount }, 'capture');
	}

	private async post(path: string, body: unknown, action: string): Promise<any> {
		// Request/response logging for every Yeeld call. The API key is never logged.
		this.logger.log(`Yeeld ${action} request: POST ${path} ${JSON.stringify(body)}`);
		try {
			const response = await firstValueFrom(
				this.httpService.post(`${this.baseUrl}${path}`, body, {
					headers: {
						Authorization: `Bearer ${this.apiKey}`,
						'Content-Type': 'application/json',
					},
					timeout: TIMEOUT_MS,
				}),
			);
			this.logger.log(`Yeeld ${action} response: HTTP ${response.status} ${JSON.stringify(response.data)}`);
			return response.data;
		} catch (error) {
			const status = error?.response?.status;
			this.logger.error(`Yeeld ${action} error: ${status ? `HTTP ${status} ` : ''}${JSON.stringify(error?.response?.data ?? error?.message)}`);
			const detail = error?.response?.data?.message || error?.message;
			throw new Error(`Yeeld ${action} failed${status ? ` (HTTP ${status})` : ''}: ${detail}`);
		}
	}
}
