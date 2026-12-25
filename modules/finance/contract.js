// What a job is billed against: the accepted price WITH GST.
//
// opportunity.acceptedValue is the same price without GST (the pipeline and
// referrer commission count it that way). Invoices are raised in GST-inclusive
// amounts, so they must be cut from — and checked against — the inclusive
// figure, or a job billed in full lands about 10% under what the customer agreed
// to pay. acceptedValueIncGst is written when the proposal is accepted; a job
// that somehow lacks it falls back to the ex-GST value plus the accepted quote's
// GST rate (acceptedGstRatePct: 0 for a no-GST quote, 10% when it was never kept).

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const DEFAULT_GST_RATE_PCT = 10;

/** The GST rate of the quote the customer accepted: 0 for a no-GST quote; 10% for a job accepted before the rate was kept. */
export const gstRateOf = (job) => {
    const rate = job?.acceptedGstRatePct;
    return rate === null || rate === undefined || rate === "" || !Number.isFinite(Number(rate)) ? DEFAULT_GST_RATE_PCT : Number(rate);
};

/** The accepted price with GST, for billing. 0 when the job has no accepted value. */
export const contractIncGstOf = (job) => {
    const inc = Number(job?.acceptedValueIncGst) || 0;
    if (inc > 0) return round2(inc);
    return round2((Number(job?.acceptedValue) || 0) * (1 + gstRateOf(job) / 100));
};
