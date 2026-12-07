import { IsString, IsNotEmpty, IsOptional, IsIn, IsInt, Min, IsUrl } from 'class-validator';

export class GetRecordByIdDto {
	@IsString()
	@IsNotEmpty()
	recordId: string;
}

export class CheckPaymentStatusDto {
	@IsString()
	@IsNotEmpty()
	recordId: string;
}

export class SendSlackMessageDto {
	@IsOptional()
	@IsString()
	message?: string;

	@IsOptional()
	@IsString()
	errorMessage?: string;

	@IsOptional()
	@IsString()
	component?: string;

	@IsOptional()
	@IsString()
	page?: string;

	@IsOptional()
	@IsString()
	userAction?: string;

	@IsOptional()
	@IsString()
	errorStack?: string;

	@IsOptional()
	@IsString()
	browserInfo?: string;

	@IsOptional()
	@IsString()
	recordId?: string;

	@IsOptional()
	errorType?: 'javascript' | 'api' | 'network' | 'validation' | 'general';

	@IsOptional()
	severity?: 'low' | 'medium' | 'high' | 'critical';

	@IsOptional()
	additionalContext?: Record<string, any>;
}

export const PAYMENT_METHOD_CHOICES = ['card', 'us_bank_account', 'customer_balance'] as const;
export type PaymentMethodChoice = typeof PAYMENT_METHOD_CHOICES[number];

export class PrepareInvoiceDto {
	@IsString()
	@IsNotEmpty()
	recordId: string;

	@IsIn(PAYMENT_METHOD_CHOICES)
	method: PaymentMethodChoice;

	@IsOptional()
	@IsString()
	confirmationTokenId?: string;

	@IsOptional()
	@IsString()
	yeeldTransactionId?: string;
}

export class PayDto {
	@IsString()
	@IsNotEmpty()
	recordId: string;

	@IsString()
	@IsNotEmpty()
	confirmationTokenId: string;

	@IsOptional()
	@IsString()
	yeeldTransactionId?: string;

	@IsInt()
	@Min(0)
	expectedSurcharge: number;

	@IsUrl({ require_tld: false })
	returnUrl: string;
}

export class DownloadDueInvoiceDto {
	@IsString()
	@IsNotEmpty()
	recordId: string;

	@IsOptional()
	@IsIn(PAYMENT_METHOD_CHOICES)
	method?: PaymentMethodChoice;
}
