import { isAxiosError } from "axios";
import type {
    CheckoutRecordResponse,
    DownloadInvoiceResponse,
    PaymentStatusResponse,
    PayRequest,
    PayResult,
    PrepareInvoiceRequest,
    PreparedInvoice,
    DueInvoices,
    PaymentMethodChoice,
} from "../types/checkout.types";
import api from "./api";

interface ApiEnvelope<T> {
    success: boolean;
    message: string;
    statusCode?: number;
    data: T;
}

/** API error that keeps the HTTP status, e.g. 409 (total changed) or 503 (surcharge unavailable). */
export class ApiRequestError extends Error {
    status?: number;

    constructor(message: string, status?: number) {
        super(message);
        this.name = 'ApiRequestError';
        this.status = status;
    }
}

const postForData = async <T>(url: string, body: unknown, fallbackMessage: string, timeout: number): Promise<T> => {
    try {
        const response = await api.post<ApiEnvelope<T>>(url, body, { timeout });
        if (!response.data.success) {
            throw new ApiRequestError(response.data.message || fallbackMessage, response.data.statusCode);
        }
        return response.data.data;
    } catch (error: unknown) {
        if (error instanceof ApiRequestError) {
            throw error;
        }
        if (isAxiosError<{ message?: string | string[] }>(error)) {
            const apiMessage = error.response?.data?.message;
            const message = Array.isArray(apiMessage) ? apiMessage.join(', ') : apiMessage;
            throw new ApiRequestError(message || fallbackMessage, error.response?.status);
        }
        throw new ApiRequestError(fallbackMessage);
    }
};

export const prepareInvoice = (request: PrepareInvoiceRequest): Promise<PreparedInvoice> =>
    postForData<PreparedInvoice>('/checkout/prepare-invoice', request, 'Could not prepare your invoice. Please try again.', 30000);

export const pay = (request: PayRequest): Promise<PayResult> =>
    postForData<PayResult>('/checkout/pay', request, 'Payment could not be completed. Please try again.', 60000);

export const getCheckoutByRecordId = async (recordId: string): Promise<CheckoutRecordResponse> => {
    try {
        const url = `/checkout/get-record?recordId=${recordId}`
        const response = await api.get<CheckoutRecordResponse>(url);

        if (!response.data.success) {
            const errorMessage = response.data.message || "Failed to fetch record";
            throw new Error(errorMessage);
        }

        return response.data;
    } catch (error: any) {
        if (error.response?.status === 404) {
            const notFoundError = new Error("Record not found") as Error & { notFound?: boolean };
            notFoundError.notFound = true;
            throw notFoundError;
        }

        if (error.response?.data) {
            const apiError = error.response.data;
            if (!apiError.success) {
                const errorMessage = apiError.message || "Failed to fetch record";
                throw new Error(errorMessage);
            }
        }

        let message = "Something went wrong while fetching record";
        if (error instanceof Error) {
            message = error.message;
        } else if (typeof error === "string") {
            message = error;
        } else if (typeof error === "object" && error !== null && "message" in error) {
            message = (error as { message: string }).message;
        }
        throw new Error(message);
    }
};

export const downloadReceipt = async (recordId: string): Promise<DownloadInvoiceResponse> => {
    try {
        const url = `/checkout/download-invoice?recordId=${recordId}`
        const response = await api.get<DownloadInvoiceResponse>(url);

        if (!response.data.success) {
            const errorMessage = response.data.message || "Failed to fetch record";
            throw new Error(errorMessage);
        }

        return response.data;
    } catch (error: any) {
        if (error.response?.data) {
            const apiError = error.response.data;
            if (!apiError.success) {
                const errorMessage = apiError.message || "Failed to fetch record";
                throw new Error(errorMessage);
            }
        }

        let message = "Something went wrong while fetching record";
        if (error instanceof Error) {
            message = error.message;
        } else if (typeof error === "string") {
            message = error;
        } else if (typeof error === "object" && error !== null && "message" in error) {
            message = (error as { message: string }).message;
        }
        throw new Error(message);
    }
};

/** Which methods already have a due invoice kept for them (card, or ACH/bank transfer). */
export const getDueInvoices = async (recordId: string): Promise<DueInvoices> => {
    const response = await api.get<ApiEnvelope<DueInvoices>>(`/checkout/due-invoices?recordId=${encodeURIComponent(recordId)}`);
    if (!response.data.success) {
        throw new ApiRequestError(response.data.message || 'Could not load your invoice.', response.data.statusCode);
    }
    return response.data.data;
};

/** The due invoice kept for `method` (card, or ACH/bank transfer). */
export const downloadInvoice = async (recordId: string, method: PaymentMethodChoice): Promise<DownloadInvoiceResponse> => {
    try {
        const url = `/checkout/download-due-invoice?recordId=${encodeURIComponent(recordId)}&method=${method}`
        const response = await api.get<DownloadInvoiceResponse>(url);

        if (!response.data.success) {
            const errorMessage = response.data.message || "Failed to fetch record";
            throw new Error(errorMessage);
        }

        return response.data;
    } catch (error: any) {
        if (error.response?.data) {
            const apiError = error.response.data;
            if (!apiError.success) {
                const errorMessage = apiError.message || "Failed to fetch record";
                throw new Error(errorMessage);
            }
        }

        let message = "Something went wrong while fetching record";
        if (error instanceof Error) {
            message = error.message;
        } else if (typeof error === "string") {
            message = error;
        } else if (typeof error === "object" && error !== null && "message" in error) {
            message = (error as { message: string }).message;
        }
        throw new Error(message);
    }
};

export const checkPaymentStatus = async (recordId: string): Promise<string> => {
    try {
        const url = `/checkout/check-payment-status?recordId=${recordId}`;
        const response = await api.get<PaymentStatusResponse>(url);

        if (!response.data.success) {
            const errorMessage = response.data.message || "Failed to fetch payment intent status";
            throw new Error(errorMessage);
        }

        return response.data.data.status;
    } catch (error: any) {
        if (error.response?.data) {
            const apiError = error.response.data;
            if (!apiError.success) {
                const errorMessage = apiError.message || "Failed to fetch payment intent status";
                throw new Error(errorMessage);
            }
        }

        let message = "Something went wrong while fetching payment intent status";
        if (error instanceof Error) {
            message = error.message;
        } else if (typeof error === "string") {
            message = error;
        } else if (typeof error === "object" && error !== null && "message" in error) {
            message = (error as { message: string }).message;
        }
        throw new Error(message);
    }
};