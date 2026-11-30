import {collectAuthorizedInvoicePages} from './mp-live-invoice-pages.mjs';

// Retry read-only search with documented alternate filters. An unsuccessful
// request is never treated as an empty history. Validate every page and retain
// only invoices of the exact authenticated provider subscription.
export async function readSubscriptionInvoices({get,subscriptionId,payerId,chargedQuantity}){
  if(typeof get!=='function'||typeof subscriptionId!=='string'||!/^[A-Za-z0-9_-]{12,80}$/.test(subscriptionId))
    throw Error('INVALID_INVOICE_SEARCH');
  const prefix='/authorized_payments/search?';
  const exact='preapproval_id='+encodeURIComponent(subscriptionId);
  const payer=/^[0-9]{1,30}$/.test(String(payerId??''))?'payer_id='+encodeURIComponent(String(payerId)):null;
  const options=[{filter:exact,paged:true,byPayer:false},{filter:exact,paged:false,byPayer:false}];
  if(payer)options.push({filter:payer,paged:true,byPayer:true},{filter:payer,paged:false,byPayer:true});
  for(let i=0;i<options.length;i++){
    const {filter,paged,byPayer}=options[i];
    let history;
    try{
      history=await collectAuthorizedInvoicePages({maxInvoices:240,pageSize:paged?20:100,
        getPage:({limit,offset})=>get(prefix+filter+(paged?'&limit='+limit+'&offset='+offset:offset?'&offset='+offset:''))});
    }catch(error){
      // Only an HTTP 400 allows a change to the query shape, never an
      // authorization error, a truncated history or a schema mismatch.
      if(error?.providerStatus===400&&i+1<options.length)continue;
      throw error;
    }
    const rows=history.results;
    if(rows.some(row=>typeof row?.preapproval_id!=='string'||!row.preapproval_id))
      throw Error('INVOICE_SUBSCRIPTION_MISSING');
    if(!byPayer&&rows.some(row=>row.preapproval_id!==subscriptionId))
      throw Error('INVOICE_SUBSCRIPTION_MISMATCH');
    const matching=rows.filter(row=>row.preapproval_id===subscriptionId);
    // A known nonzero count of charged invoices cannot be reconciled with
    // an empty result, even if a provider query succeeded.
    if(Number(chargedQuantity)>0&&!matching.length)
      throw Error('INVOICE_HISTORY_CONTRADICTS_SUBSCRIPTION');
    // An empty alternate payer history is not evidence of nonpayment when
    // the subscription has no explicit provider charge count.
    const explicitZero=chargedQuantity===0||chargedQuantity==='0';
    if(byPayer&&!matching.length&&!explicitZero)
      throw Error('INVOICE_ALTERNATE_EMPTY_UNVERIFIED');
    return {results:matching,paging:{total:matching.length,offset:0,limit:matching.length}};
  }
  throw Error('INVOICE_SEARCH_UNAVAILABLE');
}
