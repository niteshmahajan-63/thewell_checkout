export interface CheckoutRecordResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        record: CheckoutRecord;
    };
}

export interface CheckoutRecord {
    ID: string;
    Payment_Date: string;
    Stripe_Customer_ID: string;
    Stripe_Payment_ID: string;
    Payment_Status: string;
    Total_Amount: string;
    Stripe_Invoice_ID: string;
    Invoice_Name: string;
    CRM_Payment_Record_ID: string;
    Payment_Source: string;
    Invoice_Type: string;
    Company_Name: string;
    Customer_Email: string;
    /** Zoho Zip_Code, normalized by the backend (leading zeros restored). */
    zipCode: string | null;
    /** Zoho "Yes" / "No": "Yes" turns the credit card surcharge off for this client. */
    Bypass_CC_Surcharge?: string | null;
    /** Set by the backend: true when this client gets no credit card surcharge (Zoho Bypass_CC_Surcharge = Yes, or an old link). */
    surchargeBypassed?: boolean;
    dbId: string;
    Invoiced_Items: InvoicedItems[];
    Deactivated_Link: string;
}

export interface InvoicedItems {
    Product_Description: string;
    Stripe_Product_ID: string;
    Amount: string;
    Product_Name: string;
    Quantity: string;
    Stripe_Discount_ID: string;
    Stripe_Price_ID: string;
    ID: string;
    zc_display_value: string;
}

export interface PaymentIntentRequest {
    recordId: string;
}

export interface PaymentIntentResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: string;
}

export interface DownloadInvoiceResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: string;
}

export interface PaymentStatusResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        status: string;
    };
}

export interface SurchargeQuote {
    baseAmount: number;
    surcharge: number;
    total: number;
    surchargeRate: number | null;
    yeeldTransactionId: string | null;
}

export type PaymentMethodChoice = 'card' | 'us_bank_account' | 'customer_balance';

/** Whether a due invoice is kept for card, and for ACH/bank transfer (they share one). */
export interface DueInvoices {
    card: boolean;
    bank: boolean;
}

export interface PrepareInvoiceRequest {
    recordId: string;
    method: PaymentMethodChoice;
    confirmationTokenId?: string;
    yeeldTransactionId?: string;
}

export interface PreparedInvoice {
    quote: SurchargeQuote;
    invoiceId: string;
}

export interface PayRequest {
    recordId: string;
    confirmationTokenId: string;
    yeeldTransactionId?: string;
    expectedSurcharge: number;
    returnUrl: string;
}

export interface PayResult {
    clientSecret: string;
    status: string;
}
