import React from 'react'
import CheckoutHeader from './CheckoutHeader'
import PaymentForm from './PaymentForm'
import { useCheckoutContext } from '../contexts/CheckoutContext';
import Expired from './Expired';
import NextAction from './NextAction';
import { AlertTriangle, Mail, RefreshCw } from 'lucide-react';

const CheckoutContent: React.FC = () => {
    const { deactivatedLink, isLoading, nextAction, error, loadCheckoutData } = useCheckoutContext();

    if (isLoading) {
        return (
            <div className="flex justify-center items-center py-16">
				<div className="flex items-center space-x-3">
					<div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: '#BE9E44', borderTopColor: 'transparent' }}></div>
					<span style={{ color: '#C2BDB4', fontFamily: '"Inter", sans-serif', letterSpacing: '0.05em' }}>Loading...</span>
				</div>
			</div>
        );
    }

    if (deactivatedLink === 'true') {
        return <Expired />;
    }

    if (error) {
        return (
            <div className="flex justify-center px-4 py-10 sm:py-16">
                <div className="w-full max-w-lg bg-well-card border border-well-gold/30 rounded-xl p-6 sm:p-10 text-center shadow-lg">
                    <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full border border-well-gold/40 bg-well-gold/10">
                        <AlertTriangle className="h-7 w-7 text-well-gold" />
                    </div>
                    <h2 className="text-xl sm:text-2xl font-semibold text-well-ivory mb-3">
                        We couldn&rsquo;t load your payment
                    </h2>
                    <p className="text-well-ivory-dim text-sm sm:text-base mb-8 leading-relaxed">
                        Something went wrong on our end while preparing your payment details.
                        Please try again in a moment. If the problem continues, contact <strong>The Well</strong> and we&rsquo;ll sort it out.
                    </p>
                    <div className="flex flex-col sm:flex-row gap-3 justify-center">
                        <button
                            type="button"
                            onClick={() => loadCheckoutData()}
                            className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-well-gold text-well-charcoal font-semibold text-sm sm:text-base hover:bg-well-gold-dim transition-colors"
                        >
                            <RefreshCw className="h-4 w-4" />
                            Try Again
                        </button>
                        <a
                            href="mailto:info@emailthewell.com"
                            className="inline-flex items-center justify-center gap-2 px-6 py-3 border border-well-gold text-well-gold font-semibold text-sm sm:text-base hover:bg-well-gold/10 transition-colors"
                        >
                            <Mail className="h-4 w-4" />
                            Contact Us
                        </a>
                    </div>
                    <p className="mt-6 text-xs text-well-attr break-words">Error: {error}</p>
                </div>
            </div>
        );
    }

    if (deactivatedLink === null || deactivatedLink === undefined) {
        return null;
    }

    return (
        <div className="space-y-8">
            <CheckoutHeader />
            {nextAction? <NextAction /> : <PaymentForm />}
        </div>
    );
}

export default CheckoutContent