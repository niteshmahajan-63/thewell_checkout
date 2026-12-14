import { useEffect, useCallback, useState } from 'react'
import { getCheckoutByRecordId } from '../services/checkoutService'

export const useCheckout = (recordId: string) => {
    const [invoiceType, setinvoiceType] = useState<string | null>(null)
    const [deactivatedLink, setDeactivatedLink] = useState<string | null>(null)
    const [nextAction, setnextAction] = useState(false);
    const [completed, setCompleted] = useState<boolean | null>(null)
    const [amount, setAmount] = useState<string | null>(null)
    const [company, setCompany] = useState<string | null>(null)
    const [email, setEmail] = useState<string | null>(null)
    const [zipCode, setZipCode] = useState<string | null>(null)
    const [bypassCcSurcharge, setBypassCcSurcharge] = useState(false)
    const [isLoading, setIsLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)

    const loadCheckoutData = useCallback(async () => {
        if (!recordId || recordId.trim() === '') return

        try {
            setIsLoading(true)
            setError(null)

            const response = await getCheckoutByRecordId(recordId)
            const record = response.data.record

            setDeactivatedLink(record.Deactivated_Link)
            if(record.Invoice_Type === "Both One-Time and Subscription") {
                const oneTimeItem = record.Invoiced_Items.find((item: any) => item.Frequency === "One-Time");
                if(oneTimeItem) {
                    setAmount(oneTimeItem.Amount || null)
                } else {
                    setAmount(record.Total_Amount || null)
                }
            } else {
                setAmount(record.Total_Amount || null)
            }
            setCompany(record.Company_Name || null)
            setEmail(record.Customer_Email || null)
            setZipCode(record.zipCode || null)
            // Computed by the backend: Zoho Bypass_CC_Surcharge = Yes, or an old link (created before the cutoff).
            setBypassCcSurcharge(record.surchargeBypassed === true)
            setinvoiceType(record.Invoice_Type || null)
            if(record.Payment_Status === 'succeeded') {
                setCompleted(true)
            }
        } catch (error) {
            // Record doesn't exist in Zoho -> treat the link as expired
            if ((error as { notFound?: boolean })?.notFound) {
                setDeactivatedLink("true")
                return
            }
            console.error('Failed to load checkout data:', error)
            setError(error instanceof Error ? error.message : 'Failed to load checkout data')
        } finally {
            setIsLoading(false)
        }
    }, [recordId])

    useEffect(() => {
        loadCheckoutData()
    }, [loadCheckoutData])

    return {
        recordId,
        isLoading,
        error,
        deactivatedLink,
        amount,
        company,
        email,
        zipCode,
        bypassCcSurcharge,
        invoiceType,
        completed,
        setCompleted,
        loadCheckoutData,
        nextAction,
        setnextAction,
    }
}
