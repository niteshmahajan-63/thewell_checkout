import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from './ui/button'
import { io, Socket } from 'socket.io-client';
import {
    Elements,
    PaymentElement,
    useElements,
    useStripe
} from '@stripe/react-stripe-js'
import { loadStripe } from '@stripe/stripe-js'
import type { Appearance as StripeAppearance, StripeElementsOptions } from '@stripe/stripe-js'
import { env } from '../config/env'
import { useCheckoutContext } from '../contexts/CheckoutContext'
import { ApiRequestError, checkPaymentStatus, downloadInvoice, getDueInvoices, pay, prepareInvoice } from '../services/checkoutService'
import PaymentStatusModal from './PaymentStatusModal';
import type { DueInvoices, PaymentMethodChoice, SurchargeQuote } from '../types/checkout.types'

interface Appearance extends StripeAppearance {
    layout?: {
        type: 'tabs' | 'accordion' | 'spacedAccordionItems';
        defaultCollapsed?: boolean;
    };
}

type PaymentStatus = 'idle' | 'processing' | 'succeeded' | 'failed';

interface PaymentStatusApi {
    paymentStatus: PaymentStatus;
    applyPaymentStatus: (status: string, nextActionType?: string) => void;
    showFailure: (errorMessage: string) => void;
    clearStatus: () => void;
}

interface CheckoutFormProps {
    recordId: string;
    email: string;
    /** Zoho zip code, sent to Stripe as the billing ZIP so the Payment Element does not ask for one. */
    zipCode: string | null;
    /** Zoho Bypass_CC_Surcharge = Yes: hide the surcharge disclosure. */
    bypassCcSurcharge: boolean;
    method: PaymentMethodChoice;
    status: PaymentStatusApi;
    yeeldTransactionIdRef: React.MutableRefObject<string | null>;
    onChangeMethod: () => void;
    onInvoicePrepared: () => void;
    /** Reloads which invoices exist, after a failed prepare-invoice may have replaced one. */
    onInvoicePrepareFailed: () => void;
    /** Tells the parent whether the card review (final total) is on screen. */
}

const stripePromise = loadStripe(env.STRIPE_PUBLISHABLE_KEY);

const ALL_PAYMENT_METHODS: { value: PaymentMethodChoice; label: string; description: string }[] = [
    { value: 'card', label: 'Card', description: 'Credit or debit card' },
    { value: 'us_bank_account', label: 'Bank account (ACH)', description: 'US bank debit' },
    { value: 'customer_balance', label: 'Bank transfer', description: 'Transfer to our account' },
];

/** Invoice types that start a subscription: the payment method is saved for later charges, so no bank transfer. */
const SUBSCRIPTION_INVOICE_TYPES = ['Only Monthly Subscription', 'Both One-Time and Subscription'];
/** Invoice type paid through the first invoice of an incomplete subscription (backend plan kind 'subscription'). */
const MONTHLY_SUBSCRIPTION_INVOICE_TYPE = 'Only Monthly Subscription';

const SURCHARGE_DISCLOSURE =
    'Credit cards only: a surcharge of up to 3% may apply and does not exceed our cost of card acceptance. No surcharge for debit cards, ACH or bank transfer.';

const SURCHARGE_UNAVAILABLE_MESSAGE =
    'We apologize but this invoice is not currently available. Please check back later today.';

const paymentErrorMessage = (err: unknown): string => {
    if (err instanceof ApiRequestError && err.status === 503) {
        return SURCHARGE_UNAVAILABLE_MESSAGE;
    }
    return err instanceof Error ? err.message : 'An unexpected payment error occurred.';
};

/**
 * Opens a blank tab synchronously in the click handler, so Safari/iOS (and Chrome after a slow request)
 * do not block it as a popup; the invoice URL is loaded into it once known.
 */
const openPendingTab = (): Window | null => {
    const tab = window.open('', '_blank');
    // The external invoice page must not get a handle back to this page (reverse tabnabbing).
    if (tab) tab.opener = null;
    return tab;
};

const showInTab = (tab: Window | null, url: string) => {
    if (tab) {
        tab.location.href = url;
    } else {
        window.location.assign(url);
    }
};

/** ACH and bank transfer share one invoice; card has its own. */
const invoiceGroup = (method: PaymentMethodChoice): keyof DueInvoices => (method === 'card' ? 'card' : 'bank');

const formatCents = (cents: number) =>
    (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const appearance: Appearance = {
    theme: 'flat',
    variables: {
        fontFamily: ' "Gill Sans", sans-serif',
        fontLineHeight: '1.5',
        borderRadius: '10px',
        colorBackground: '#F6F8FA',
        accessibleColorOnColorPrimary: '#262626'
    },
    layout: {
        type: 'tabs',
        defaultCollapsed: false,
    },
    rules: {
        '.Block': {
            backgroundColor: 'var(--colorBackground)',
            boxShadow: 'none',
            padding: '12px'
        },
        '.Input': {
            padding: '12px'
        },
        '.Input:disabled, .Input--invalid:disabled': {
            color: 'lightgray'
        },
        '.Tab': {
            padding: '10px 12px 8px 12px',
            border: 'none'
        },
        '.Tab:hover': {
            border: 'none',
            boxShadow: '0px 1px 1px rgba(0, 0, 0, 0.03), 0px 3px 7px rgba(18, 42, 66, 0.04)'
        },
        '.Tab--selected, .Tab--selected:focus, .Tab--selected:hover': {
            border: 'none',
            backgroundColor: '#fff',
            boxShadow: '0 0 0 1.5px var(--colorPrimaryText), 0px 1px 1px rgba(0, 0, 0, 0.03), 0px 3px 7px rgba(18, 42, 66, 0.04)'
        },
        '.Label': {
            fontWeight: '500'
        }
    }
};

/** Gold submit/continue button in THE WELL style. */
const GoldButton: React.FC<{
    disabled: boolean;
    loading: boolean;
    type?: 'button' | 'submit';
    onClick?: () => void;
    children: React.ReactNode;
}> = ({ disabled, loading, type = 'submit', onClick, children }) => (
    <Button
        type={type}
        onClick={onClick}
        disabled={disabled}
        className={`px-6 py-3 w-full rounded-md font-medium transition-all duration-200 ${disabled
            ? 'opacity-70 cursor-not-allowed'
            : 'transform hover:-translate-y-0.5 hover:shadow-lg'
            }`}
        style={{
            backgroundColor: disabled ? '#D4BC76' : '#BE9E44',
            color: '#fff',
        }}
        onMouseOver={(e) => {
            if (!disabled) {
                e.currentTarget.style.backgroundColor = '#967D35'
            }
        }}
        onMouseOut={(e) => {
            if (!disabled) {
                e.currentTarget.style.backgroundColor = '#BE9E44'
            }
        }}
    >
        {loading ? (
            <span className="flex items-center justify-center space-x-2">
                <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                <span>Processing...</span>
            </span>
        ) : children}
    </Button>
);

/**
 * Payment status for the record: initial check on load, live updates over Socket.IO and the status modal state.
 * Lives above the per-method Elements so switching payment method does not reconnect the socket.
 */
const usePaymentStatus = (recordId: string) => {
    const { setCompleted, setnextAction } = useCheckoutContext();
    const [message, setMessage] = useState<string | null>(null);
    const [paymentStatus, setPaymentStatus] = useState<PaymentStatus>('idle');
    const [showStatusModal, setShowStatusModal] = useState(false);
    const socketRef = useRef<Socket | null>(null);

    useEffect(() => {
        if (recordId) {
            const fetchPaymentStatus = async () => {
                try {
                    const status = await checkPaymentStatus(recordId);

                    if (status == 'processing') {
                        setPaymentStatus('processing');
                        setMessage('Processing your payment – please don’t refresh or close this window.');
                        setShowStatusModal(true);
                    } else if (status == 'requires_action') {
                        setnextAction(true);
                    }
                } catch (err) {
                    console.error('Stripe payment intent error:', err);
                }
            };

            fetchPaymentStatus();
        }

        if (recordId && !socketRef.current) {
            const socket = io(`${env.SOCKET_URL}`, {
                transports: ['websocket'],
                forceNew: true,
                timeout: 20000,
                reconnection: true,
                reconnectionAttempts: 5,
                reconnectionDelay: 1000,
            });

            socketRef.current = socket;

            socket.on('connect', () => {
                socket.emit('join', { recordID: recordId });
            });

            socket.on('payment_failed', (data: { paymentId: string; error: string }) => {
                setMessage(data.error);
                setPaymentStatus('failed');
                setShowStatusModal(true);
            });

            socket.on('payment_succeeded', (data: { paymentId: string }) => {
                console.info('Payment succeeded:', data);
                setMessage('Payment successful!');
                setPaymentStatus('succeeded');
                setShowStatusModal(true);
                setCompleted(true);
            });

            socket.on('connect_error', (error) => {
                console.error('Socket connection error:', error);
            });

            socket.on('reconnect', () => {
                socket.emit('join', { recordID: recordId });
            });
        }

        return () => {
            if (socketRef.current) {
                socketRef.current.disconnect();
                socketRef.current = null;
            }
        };
    }, [recordId]);

    const applyPaymentStatus = useCallback((status: string, nextActionType?: string) => {
        switch (status) {
            case 'succeeded':
                setMessage('Payment successful!');
                setPaymentStatus('succeeded');
                setShowStatusModal(true);
                setCompleted(true);
                break;

            case 'processing':
                setMessage('Processing your payment – please don’t refresh or close this window.');
                setPaymentStatus('processing');
                setShowStatusModal(true);
                break;

            case 'requires_action':
                if (nextActionType === 'verify_with_microdeposits') {
                    setnextAction(true);
                }
                break;

            default:
                setMessage(`Payment status: ${status}`);
                setShowStatusModal(true);
                break;
        }
    }, [setCompleted, setnextAction]);

    const showFailure = useCallback((errorMessage: string) => {
        setMessage(errorMessage);
        setShowStatusModal(true);
        setPaymentStatus('failed');
    }, []);

    const clearStatus = useCallback(() => {
        setShowStatusModal(false);
        setPaymentStatus('idle');
        setMessage(null);
    }, []);

    return { message, paymentStatus, showStatusModal, applyPaymentStatus, showFailure, clearStatus };
};

/** The Stripe form for the chosen method, then (card only, with or without a surcharge) the review. */
const CheckoutForm: React.FC<CheckoutFormProps> = ({
    recordId, email, zipCode, bypassCcSurcharge, method, status, yeeldTransactionIdRef, onChangeMethod, onInvoicePrepared, onInvoicePrepareFailed,
}) => {
    // Zoho is the only source of the ZIP (it also drives the surcharge), so Stripe's own Country/ZIP
    // fields are hidden and the Zoho values are passed instead. Without a Zoho ZIP, Stripe asks as before.
    const useZohoAddress = Boolean(zipCode);
    const [isLoading, setIsLoading] = useState(false);
    const [isPaymentElementReady, setIsPaymentElementReady] = useState(false);
    const [step, setStep] = useState<'details' | 'review'>('details');
    const [quote, setQuote] = useState<SurchargeQuote | null>(null);
    const [confirmationTokenId, setConfirmationTokenId] = useState<string | null>(null);
    const stripe = useStripe();
    const elements = useElements();
    const { applyPaymentStatus, showFailure, clearStatus, paymentStatus } = status;

    const resetToDetails = () => {
        setStep('details');
        setQuote(null);
        setConfirmationTokenId(null);
    };

    const submitPayment = async (tokenId: string, expectedSurcharge: number, yeeldTransactionId: string | null) => {
        if (!stripe) {
            return;
        }

        try {
            const result = await pay({
                recordId,
                confirmationTokenId: tokenId,
                yeeldTransactionId: yeeldTransactionId ?? undefined,
                expectedSurcharge,
                returnUrl: window.location.href,
            });

            if (result.status !== 'requires_action') {
                applyPaymentStatus(result.status);
                return;
            }

            const { paymentIntent: pending } = await stripe.retrievePaymentIntent(result.clientSecret);
            if (pending?.next_action?.type === 'verify_with_microdeposits') {
                applyPaymentStatus('requires_action', 'verify_with_microdeposits');
                return;
            }

            const { error, paymentIntent } = await stripe.handleNextAction({ clientSecret: result.clientSecret });
            if (error) {
                resetToDetails();
                showFailure(error.message || 'Payment authentication failed.');
                return;
            }
            if (paymentIntent) {
                applyPaymentStatus(paymentIntent.status, paymentIntent.next_action?.type);
            }
        } catch (err) {
            console.error('Payment error:', err);
            // A ConfirmationToken is single-use, so any retry starts again from the Payment Element.
            resetToDetails();
            if (err instanceof ApiRequestError && err.status === 409) {
                showFailure('The payment total changed. Please review it and click Pay again.');
                return;
            }
            showFailure(paymentErrorMessage(err));
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();

        if (!stripe || !elements || !isPaymentElementReady || isLoading) {
            return;
        }

        setIsLoading(true);
        clearStatus();

        try {
            if (step === 'review' && quote && confirmationTokenId) {
                await submitPayment(confirmationTokenId, quote.surcharge, quote.yeeldTransactionId);
                return;
            }

            const { error: submitError } = await elements.submit();
            if (submitError) {
                return;
            }

            const { error, confirmationToken } = await stripe.createConfirmationToken({
                elements,
                params: {
                    payment_method_data: {
                        billing_details: {
                            email: email,
                            ...(useZohoAddress && zipCode
                                ? { address: { country: 'US', postal_code: zipCode } }
                                : {}),
                        }
                    },
                    return_url: window.location.href,
                },
            });

            if (error || !confirmationToken) {
                showFailure(error?.message || 'An unexpected error occurred.');
                return;
            }

            if (method !== 'card') {
                // ACH and bank transfer are never surcharged; their invoice was prepared on the method screen.
                await submitPayment(confirmationToken.id, 0, null);
                return;
            }

            // Card: now that we know credit vs debit, quote the surcharge and prepare the invoice for that total.
            const prepared = await prepareInvoice({
                recordId,
                method: 'card',
                confirmationTokenId: confirmationToken.id,
                yeeldTransactionId: yeeldTransactionIdRef.current ?? undefined,
            }).catch((err) => {
                onInvoicePrepareFailed();
                throw err;
            });
            onInvoicePrepared();
            if (prepared.quote.yeeldTransactionId) {
                yeeldTransactionIdRef.current = prepared.quote.yeeldTransactionId;
            }

            // Every card payment gets the review, even with no surcharge, so the customer sees the total
            // and can download the invoice before paying.
            setQuote(prepared.quote);
            setConfirmationTokenId(confirmationToken.id);
            setStep('review');
        } catch (err) {
            console.error('Payment error:', err);
            showFailure(paymentErrorMessage(err));
        } finally {
            setIsLoading(false);
        }
    };

    const isPaymentUnavailable = isLoading || !stripe || !elements || !isPaymentElementReady || paymentStatus === 'processing';

    const buttonLabel = step === 'review' && quote
        ? `Confirm and pay ${formatCents(quote.total)}`
        : method === 'card' ? 'Continue' : 'Pay Now';

    return (
        <form onSubmit={handleSubmit} className="w-full">
            <div className={`mb-4 sm:mb-6 max-w-lg mx-auto ${step === 'review' ? 'hidden' : ''}`}>
                <button
                    type="button"
                    onClick={onChangeMethod}
                    disabled={isLoading}
                    className="mb-3 text-sm font-medium underline text-gray-700 hover:text-gray-900 disabled:opacity-50"
                >
                    ← Choose a different payment method
                </button>
                <div className="border border-gray-300 rounded-md p-3 sm:p-4 bg-white shadow-sm transition-all hover:shadow">
                    <PaymentElement
                        onReady={() => setIsPaymentElementReady(true)}
                        options={{
                            layout: {
                                type: 'tabs',
                                defaultCollapsed: false,
                                radios: false,
                                spacedAccordionItems: false
                            },
                            fields: {
                                billingDetails: {
                                    email: 'never',
                                    ...(useZohoAddress
                                        ? { address: { country: 'never', postalCode: 'never' } }
                                        : {}),
                                }
                            },
                            // Link (and the Klarna it offers as a funding source) would confirm as type `link`,
                            // which our PaymentIntent does not accept and which would skip the credit card surcharge.
                            wallets: { link: 'never' },
                        }}
                    />
                </div>
                {method === 'card' && !bypassCcSurcharge && (
                    <p className="mt-3 text-xs text-gray-500 leading-relaxed">
                        {SURCHARGE_DISCLOSURE} The exact amount is shown before you pay.
                    </p>
                )}
            </div>

            {step === 'review' && quote && (
                <div className="mb-4 sm:mb-6 max-w-lg mx-auto border border-gray-300 rounded-md p-3 sm:p-4 bg-white shadow-sm">
                    <h2 className="text-sm font-semibold text-gray-900 mb-3">Review your payment</h2>
                    <dl className="space-y-2 text-sm">
                        <div className="flex justify-between">
                            <dt className="text-gray-600">Amount due</dt>
                            <dd className="text-gray-900">{formatCents(quote.baseAmount)}</dd>
                        </div>
                        {quote.surcharge > 0 && (
                            <div className="flex justify-between">
                                <dt className="text-gray-600">
                                    Credit card surcharge{quote.surchargeRate !== null ? ` (${quote.surchargeRate}%)` : ''}
                                </dt>
                                <dd className="text-gray-900">{formatCents(quote.surcharge)}</dd>
                            </div>
                        )}
                        <div className="flex justify-between border-t border-gray-200 pt-2 font-semibold">
                            <dt className="text-gray-900">Total</dt>
                            <dd className="text-gray-900">{formatCents(quote.total)}</dd>
                        </div>
                    </dl>
                    {quote.surcharge > 0 && (
                        <p className="mt-3 text-xs text-gray-500 leading-relaxed">
                            This surcharge applies because you are paying with a credit card. It does not exceed our cost of card acceptance.
                            Pay with a debit card or ACH to avoid it.
                        </p>
                    )}
                    <button
                        type="button"
                        onClick={onChangeMethod}
                        disabled={isLoading}
                        className="mt-3 text-sm font-medium underline text-gray-700 hover:text-gray-900 disabled:opacity-50"
                    >
                        Choose a different payment method
                    </button>
                </div>
            )}

            <div className="max-w-lg mx-auto">
                <GoldButton disabled={isPaymentUnavailable} loading={isLoading}>
                    {buttonLabel}
                </GoldButton>
            </div>
        </form>
    );
};

/** Step 1: our own payment method screen. */
const PaymentMethodSelector: React.FC<{
    methods: typeof ALL_PAYMENT_METHODS;
    selected: PaymentMethodChoice;
    onSelect: (method: PaymentMethodChoice) => void;
    onContinue: () => void;
    busy: boolean;
}> = ({ methods, selected, onSelect, onContinue, busy }) => (
    <div className="w-full max-w-lg mx-auto">
        <h2 className="text-sm font-semibold text-gray-900 mb-3">Choose how to pay</h2>
        <div className="space-y-3 mb-4 sm:mb-6" role="radiogroup" aria-label="Payment method">
            {methods.map((option) => {
                const isSelected = option.value === selected;
                return (
                    <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={isSelected}
                        onClick={() => onSelect(option.value)}
                        disabled={busy}
                        className={`w-full text-left border rounded-md p-3 sm:p-4 bg-white shadow-sm transition-all hover:shadow flex items-start gap-3 ${isSelected ? 'border-[#BE9E44] ring-1 ring-[#BE9E44]' : 'border-gray-300'}`}
                    >
                        <span className={`mt-1 h-4 w-4 shrink-0 rounded-full border-2 ${isSelected ? 'border-[#BE9E44] bg-[#BE9E44]' : 'border-gray-400'}`} />
                        <span>
                            <span className="block text-sm font-semibold text-gray-900">{option.label}</span>
                            <span className="block text-xs text-gray-500">{option.description}</span>
                        </span>
                    </button>
                );
            })}
        </div>
        <GoldButton type="button" onClick={onContinue} disabled={busy} loading={busy}>
            Continue
        </GoldButton>
    </div>
);

const StripeCheckout: React.FC = () => {
    const { recordId, company, amount, email, zipCode, bypassCcSurcharge, error, isLoading, invoiceType } = useCheckoutContext();
    const amountInCents = Math.round(Number(amount) * 100);
    const hasValidAmount = Number.isFinite(amountInCents) && amountInCents > 0;
    const startsSubscription = SUBSCRIPTION_INVOICE_TYPES.includes(invoiceType ?? '');
    // Only this type pays through a subscription's first invoice; setup_then_subscription pays a one-time invoice.
    const isMonthlySubscription = invoiceType === MONTHLY_SUBSCRIPTION_INVOICE_TYPE;
    const paymentMethods = useMemo(
        () => ALL_PAYMENT_METHODS.filter((option) => !(startsSubscription && option.value === 'customer_balance')),
        [startsSubscription],
    );
    const [method, setMethod] = useState<PaymentMethodChoice | null>(null);
    const [selectedMethod, setSelectedMethod] = useState<PaymentMethodChoice>('card');
    const [isPreparing, setIsPreparing] = useState(false);
    // Which methods have a due invoice kept for them (card, or ACH/bank transfer). Loaded from the backend,
    // so the card invoice is offered again after switching method or reloading. Only the invoice for the
    // method on screen is offered, so an ACH invoice is not downloaded on the card step.
    const [dueInvoices, setDueInvoices] = useState<DueInvoices>({ card: false, bank: false });
    // True once the card review (final total, surcharge known) is on screen.
    const [isInvoiceLoading, setIsInvoiceLoading] = useState(false);
    const [invoiceError, setInvoiceError] = useState<string | null>(null);
    const yeeldTransactionIdRef = useRef<string | null>(null);
    const status = usePaymentStatus(recordId);

    // One deferred Elements instance per chosen method (keyed below), showing only that method.
    // Subscriptions save the payment method for the monthly charges, which the PaymentIntent expects too.
    const options: StripeElementsOptions = useMemo(() => ({
        mode: 'payment',
        amount: hasValidAmount ? amountInCents : 0,
        currency: 'usd',
        paymentMethodTypes: method ? [method] : ['card'],
        ...(startsSubscription ? { setupFutureUsage: 'off_session' as const } : {}),
        appearance,
    }), [amountInCents, hasValidAmount, method, startsSubscription]);

    const refreshDueInvoices = useCallback(async () => {
        try {
            setDueInvoices(await getDueInvoices(recordId));
        } catch (err) {
            console.error('Load due invoices error:', err);
        }
    }, [recordId]);

    useEffect(() => {
        if (recordId) {
            refreshDueInvoices();
        }
    }, [recordId, refreshDueInvoices]);

    const markInvoiceReady = (choice: PaymentMethodChoice) =>
        setDueInvoices((prev) => ({ ...prev, [invoiceGroup(choice)]: true }));

    const handleContinue = async () => {
        setInvoiceError(null);
        status.clearStatus();
        if (selectedMethod === 'card' && isMonthlySubscription) {
            // A subscription invoice comes with an incomplete subscription, so it is not created for every card
            // visitor: the card page prepares it only when Download Invoice is clicked (lazy, like the method screen).
            setMethod(selectedMethod);
            return;
        }
        // ACH and bank transfer have no surcharge, so their due invoice is final right away. Card gets an
        // invoice at the base amount (or keeps its open one) so it can be downloaded before card entry;
        // entering a credit card replaces it with the surcharged total.
        setIsPreparing(true);
        try {
            await prepareInvoice({ recordId, method: selectedMethod });
            markInvoiceReady(selectedMethod);
        } catch (err) {
            console.error('Prepare invoice error:', err);
            if (selectedMethod !== 'card') {
                refreshDueInvoices();
                status.showFailure(paymentErrorMessage(err));
                return;
            }
            // Card can still be paid: the invoice is prepared again once the card is entered, and the
            // Download button stays hidden until then (an older card invoice may be stale).
            setDueInvoices((prev) => ({ ...prev, card: false }));
        } finally {
            setIsPreparing(false);
        }
        setMethod(selectedMethod);
    };

    const handleChangeMethod = () => {
        setInvoiceError(null);
        setMethod(null);
    };

    // Download Invoice is shown only once a due invoice exists for the method on screen.
    const isInvoiceReady = method !== null && dueInvoices[invoiceGroup(method)];
    // On the method screen the button is always offered; the base invoice is prepared on click.
    const isMethodScreen = method === null;
    // Monthly subscription, card page without a card invoice yet: the invoice is prepared on click.
    const isLazyCardInvoice = method === 'card' && isMonthlySubscription && !isInvoiceReady;
    const showDownloadButton = isMethodScreen || isInvoiceReady || isLazyCardInvoice;

    const handleDownloadInvoice = async () => {
        if (!isInvoiceReady || method === null || isInvoiceLoading) return;
        const tab = openPendingTab();
        setInvoiceError(null);
        try {
            const data = await downloadInvoice(recordId, method);
            if (!data?.data) {
                throw new Error('Download invoice returned no URL');
            }
            showInTab(tab, data.data);
        } catch (err) {
            tab?.close();
            console.error('Error downloading invoice:', err);
            // The invoice may be gone (e.g. voided, or an expired subscription's first invoice): reload which
            // invoices exist so the button offers a fresh one.
            refreshDueInvoices();
            setInvoiceError('We could not load your invoice. Please try again.');
        }
    };

    // Prepares the invoice for `choice` without a card (no surcharge), then downloads it.
    // Method screen: the base invoice through the no-surcharge (bank) path. It reuses an open base invoice of
    // either method, so it is normally the same invoice the card page offers later. The card path is not used
    // there: after a credit card quote it would return the surcharged card invoice.
    // Card page of a monthly subscription: the card path without a token (base invoice, or the kept card invoice).
    const handlePrepareAndDownload = async (choice: PaymentMethodChoice) => {
        if (isInvoiceLoading) return;
        const tab = openPendingTab();
        setIsInvoiceLoading(true);
        setInvoiceError(null);
        try {
            await prepareInvoice({ recordId, method: choice });
            markInvoiceReady(choice);
            const data = await downloadInvoice(recordId, choice);
            if (!data?.data) {
                throw new Error('Download invoice returned no URL');
            }
            showInTab(tab, data.data);
        } catch (err) {
            tab?.close();
            console.error('Error preparing invoice for download:', err);
            refreshDueInvoices();
            setInvoiceError('We could not load your invoice. Please try again.');
        } finally {
            setIsInvoiceLoading(false);
        }
    };

    const handleDownloadClick = () => {
        if (isMethodScreen) {
            handlePrepareAndDownload('us_bank_account');
        } else if (isLazyCardInvoice) {
            handlePrepareAndDownload('card');
        } else {
            handleDownloadInvoice();
        }
    };

    const isDownloadDisabled = isInvoiceLoading || (isMethodScreen && isPreparing);

    if (isLoading) {
        return (
            <div className="flex justify-center items-center py-16">
                <div className="flex items-center space-x-3">
                    <div className="w-6 h-6 border-2 border-well-primary border-t-transparent rounded-full animate-spin"></div>
                    <span className="text-gray-300">Loading...</span>
                </div>
            </div>
        );
    }

    return (
        <div className="w-full min-h-screen flex flex-col lg:flex-row bg-gray-50 overflow-x-hidden">
            {/* Left Panel */}
            <div className="w-full lg:w-1/2 flex flex-col py-3 px-4 sm:px-5 relative bg-white">
                {/* Rest of the content centered */}
                <div className="flex flex-1">
                    <div className="flex flex-col items-center justify-center w-full">
                        {/* Logo - Aligned with image left edge */}
                        <div className="mb-8 lg:mb-20 w-full max-w-[30rem] px-4 sm:px-0 text-left">
                            <div className="flex items-center gap-3">
                                <div className="bg-well-charcoal rounded-lg p-2 flex items-center justify-center">
                                    <img src="/the-well-mark-gold.png" alt="The Well Logo" className="h-12 w-12 sm:h-14 sm:w-14" />
                                </div>
                                <span className="text-black text-xl sm:text-2xl font-semibold tracking-tight">
                                    THE WELL
                                </span>
                            </div>
                        </div>

                        {/* Plan Information - Aligned with image left edge */}
                        <div className="mb-8 w-full max-w-[30rem] px-4 sm:px-0 text-left">
                            <div className="inline-flex items-center py-1 rounded-full bg-white/10 mb-3">
                                <span className="text-black text-sm font-medium">{company || 'Company'}</span>
                            </div>
                            <div className="flex items-baseline justify-start">
                                <span className="text-xl sm:text-2xl font-bold text-black leading-none">
                                    ${amount ? Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00'}
                                </span>
                            </div>
                        </div>

                        {/* Center Section - Large Visual Card */}
                        <div className="flex items-center justify-center mb-6 relative w-full px-4 sm:px-0">
                            <img
                                src="/78792.jpg"
                                alt="Visual Card"
                                className="w-full max-w-[30rem] h-auto aspect-[16/9] object-cover rounded-2xl shadow-2xl border border-white/20 bg-white/10 backdrop-blur-sm"
                            />
                            {showDownloadButton && (
                            <button
                                type="button"
                                className="absolute top-4 left-1/2 transform -translate-x-1/2 px-3 sm:px-4 py-1.5 sm:py-2 rounded-full shadow-lg transition-all duration-200 text-sm sm:text-base font-medium disabled:opacity-70 disabled:cursor-not-allowed"
                                style={{
                                    backgroundColor: '#BE9E44',
                                    color: '#fff',
                                    transition: 'background-color 0.2s ease-in-out'
                                }}
                                onMouseOver={(e) => { if (!isDownloadDisabled) e.currentTarget.style.backgroundColor = '#967D35' }}
                                onMouseOut={(e) => e.currentTarget.style.backgroundColor = '#BE9E44'}
                                onClick={handleDownloadClick}
                                disabled={isDownloadDisabled}
                                aria-busy={isInvoiceLoading}
                            >
                                {isInvoiceLoading ? 'Preparing invoice...' : 'Download Invoice'}
                            </button>
                            )}
                        </div>
                        {invoiceError && (
                            <p role="alert" className="-mt-3 mb-6 w-full max-w-[30rem] px-4 sm:px-0 text-xs text-red-600 text-center">
                                {invoiceError}
                            </p>
                        )}
                    </div>
                </div>

            </div>

            {/* Right Panel */}
            <div className="w-full lg:w-1/2 flex flex-col justify-start lg:justify-center px-4 sm:px-8 py-4 bg-white min-h-screen overflow-y-auto">
                <div className="max-w-lg mx-auto w-full px-4 sm:px-0">
                    {/* Header */}
                    <div className="mb-4">
                        <h1 className="text-lg sm:text-xl font-bold text-gray-900 mb-2 leading-tight">
                            Complete Your Payment
                        </h1>
                        <p className="text-gray-600 text-xs sm:text-sm leading-relaxed">
                            Your payment receipt will be ready to download after you complete the payment.
                        </p>
                    </div>

                    {/* Error Message */}
                    {error && (
                        <div className="p-2 sm:p-3 mb-4 rounded-lg bg-red-50 border border-red-200 text-red-700">
                            <div className="flex items-start">
                                <svg className="h-3 w-3 sm:h-4 sm:w-4 text-red-400 mr-2 mt-0.5 flex-shrink-0" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                                    <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                                </svg>
                                <div>
                                    <span className="font-medium text-xs sm:text-sm">Payment Error</span>
                                    <p className="mt-1 text-xs sm:text-sm">{error}</p>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Payment Form */}
                    {!hasValidAmount ? (
                        <div className="flex flex-col items-center justify-center py-4 sm:py-6">
                            <div className="relative">
                                <div className="animate-spin rounded-full h-5 w-5 sm:h-6 sm:w-6 border-2 border-gray-200 border-t-well-primary"></div>
                                <div className="absolute inset-0 rounded-full border-2 border-gray-100"></div>
                            </div>
                            <p className="mt-3 text-gray-500 text-xs sm:text-sm">Initializing secure payment...</p>
                        </div>
                    ) : (
                        <div className="bg-white border border-gray-200 rounded-lg p-3 sm:p-6 shadow-sm hover:shadow-md transition-all duration-200">
                            {method === null ? (
                                <PaymentMethodSelector
                                    methods={paymentMethods}
                                    selected={selectedMethod}
                                    onSelect={setSelectedMethod}
                                    onContinue={handleContinue}
                                    busy={isPreparing || isInvoiceLoading || status.paymentStatus === 'processing'}
                                />
                            ) : (
                                <Elements key={method} stripe={stripePromise} options={options}>
                                    <CheckoutForm
                                        recordId={recordId}
                                        email={email || ''}
                                        zipCode={zipCode}
                                        bypassCcSurcharge={bypassCcSurcharge}
                                        method={method}
                                        status={status}
                                        yeeldTransactionIdRef={yeeldTransactionIdRef}
                                        onChangeMethod={handleChangeMethod}
                                        onInvoicePrepared={() => markInvoiceReady('card')}
                                        onInvoicePrepareFailed={refreshDueInvoices}
                                    />
                                </Elements>
                            )}
                        </div>
                    )}

                    {status.showStatusModal && status.paymentStatus !== 'idle' && status.message && (
                        <PaymentStatusModal
                            status={status.paymentStatus}
                            message={status.message}
                            onClose={status.paymentStatus === 'failed' ? status.clearStatus : undefined}
                        />
                    )}
                </div>
            </div>
        </div>
    );
};

export default StripeCheckout
