import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.10";
import { checkStudentCheckoutGate, priorSubscriptionCheckoutGate } from "../_shared/student-checkout-gates.mjs";
import { verifyCreatedMonthlyPreapproval, verifiedMercadoPagoCheckoutUrl, verifyFreshPendingCheckoutResponse } from "../_shared/mp-live-checkout-proof.mjs";
import { verifyProviderBuyer } from "../_shared/mp-live-buyer-proof.mjs";
import { recoverExistingPendingPreapproval } from "../_shared/mp-live-recover-pending.mjs";

/**
 * STAGED PUBLIC LAUNCH CODE — do NOT deploy this function alone.
 * Production checkout becomes capable of making real recurring subscriptions
 * only AFTER independent production, final-approval, checkout and seller
 * secrets are explicitly enabled; account identity, terms and price remain
 * verified server-side. Activate periodic reconciliation and cancellation
 * BEFORE allowing any buyer to start a recurring subscription.
 *
 * POST requires authenticated, email-confirmed Supabase STUDENT account.
 * Never accepts user_id, buyer email, merchant token or amount from browser.
 */
const URL_SUPABASE = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const PROD_TOKEN = Deno.env.get("SHAMATHA_MP_PRODUCTION_ACCESS_TOKEN") || "";
const PROD_SELLER_ID = Deno.env.get("SHAMATHA_MP_PRODUCTION_SELLER_ID") || "";
const PRODUCTION_ENABLED = Deno.env.get("SHAMATHA_BILLING_PRODUCTION_ENABLED") === "true";
const LAUNCH_APPROVED = Deno.env.get("SHAMATHA_BILLING_FINAL_LAUNCH_APPROVED") === "true";
const CHECKOUT_ENABLED = Deno.env.get("SHAMATHA_MP_PRODUCTION_CREATE_ENABLED") === "true";
const ORIGIN = "https://ttamosauskas.github.io";
const CHECKOUT_BACK_URL = ORIGIN + "/shamatha/minha-assinatura.html?checkout=return";
const AMOUNT_CENTS = 18000;
// Go-live code prepared by explicit owner request to serve ALL eligible
// students. Backend remains OFF unless the three independent production
// kill switches are deliberately enabled in Supabase Secrets.
const PRELAUNCH_CHECKOUT_LOCKED = false;
const TERMS_VERSION = "shamatha-r180-monthly-v1";
// Never allow the previously tested fake seller to receive production checkout requests.
const FAKE_SELLER_ID = "3778352536";
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store"
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
function halt(reason: string, status = 400): never {
  throw Object.assign(new Error(reason), { status });
}
const admin = createClient(URL_SUPABASE, SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

function validSubscriptionId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{12,64}$/.test(id);
}
function validEmail(email: unknown): email is string {
  return typeof email === "string" && email.length <= 255 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
async function mpGet(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: "Bearer " + PROD_TOKEN },
      signal: controller.signal
    });
    if (!res.ok) {
      const operation=url.includes("/preapproval/search")?"subscription_search":url.includes("/preapproval/")?"subscription_get":"seller_get";
      console.warn("checkout provider read failed",operation,res.status);
      halt("PROVIDER_READ_ERROR",502);
    }
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function verifiedBuyer(remote: unknown, buyerEmail: string) {
  return await verifyProviderBuyer({
    remote,payerEmail:buyerEmail,
    fetchPage:({payerEmail,offset,limit})=>mpGet(
      "https://api.mercadopago.com/preapproval/search?payer_email="+
      encodeURIComponent(payerEmail)+"&limit="+limit+"&offset="+offset)
  });
}

async function requireStudent(req: Request) {
  const jwt = String(req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!jwt) halt("AUTH_REQUIRED", 401);
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data?.user) halt("SESSION_INVALID", 401);
  const authUser = data.user;
  if (!validEmail(authUser.email)) halt("VERIFIED_EMAIL_REQUIRED", 403);
  const { data: profile, error: profileError } = await admin.from("profiles")
    .select("id,role,access_status").eq("id", authUser.id).maybeSingle();
  if (profileError || !profile) halt("PROFILE_NOT_FOUND", 403);
  return { authUser, profile };
}

async function existingOpenIntent(userId: string) {
  const { data, error } = await admin.from("billing_checkout_intents")
    .select("id,state,mp_preapproval_id,checkout_url,terms_version,terms_accepted_at")
    .eq("user_id", userId).eq("environment", "production")
    .in("state", ["creating", "created", "needs_review"]).maybeSingle();
  if (error) halt("INTENT_READ_FAILED", 503);
  return data;
}

async function resumeExisting(intent: {
  id: string; state: string; mp_preapproval_id: string | null;
  checkout_url: string | null;
  terms_version: string | null; terms_accepted_at: string | null
}, userId: string, userEmail: string) {
  if (intent.state !== "created" ||
      intent.terms_version !== TERMS_VERSION || !intent.terms_accepted_at ||
      !validSubscriptionId(intent.mp_preapproval_id) ||
      !verifiedMercadoPagoCheckoutUrl(intent.checkout_url,intent.mp_preapproval_id)) {
    halt("EXISTING_ATTEMPT_REQUIRES_REVIEW", 409);
  }
  // Never hand back a paid/authorized link, and never create another subscription.
  const remote = await mpGet("https://api.mercadopago.com/preapproval/" +
    encodeURIComponent(intent.mp_preapproval_id));
  try {
    const buyerVerified=await verifiedBuyer(remote,userEmail);
    const proof=verifyCreatedMonthlyPreapproval({
      remote,sellerId:PROD_SELLER_ID,userId,intentId:intent.id,
      payerEmail:userEmail,requirePending:false,buyerVerified
    });
    if(proof.id!==intent.mp_preapproval_id ||
       (remote.status==="pending"&&
        (!verifiedMercadoPagoCheckoutUrl(remote.init_point,proof.id)||
         remote.init_point!==intent.checkout_url)))
      halt("EXISTING_CHECKOUT_NEEDS_REVIEW",409);
  }catch(_error){halt("EXISTING_CHECKOUT_NEEDS_REVIEW",409);}
  if (remote.status !== "pending") {
    return { state: "awaiting_reconciliation", checkoutUrl: null, reused: true };
  }
  return { state: "pending", checkoutUrl: intent.checkout_url, reused: true };
}

// Recover the *original* provider attempt, if one exists. This performs only
// authenticated GET requests to Mercado Pago. It must never POST a second
// subscription while the old creation outcome is ambiguous.
async function recoverExistingReview(intent: {
  id: string; state: string; mp_preapproval_id: string | null;
  checkout_url: string | null; terms_version: string | null;
  terms_accepted_at: string | null
}, userId: string, userEmail: string) {
  if(intent.state!=="needs_review"||
     intent.terms_version!==TERMS_VERSION||!intent.terms_accepted_at)
    halt("EXISTING_ATTEMPT_REQUIRES_REVIEW",409);

  let recovered: {id:string;checkoutUrl:string;providerStatus:string};
  try {
    recovered=await recoverExistingPendingPreapproval({
      userId,intentId:intent.id,payerEmail:userEmail,sellerId:PROD_SELLER_ID,
      fetchPage:({payerEmail,offset,limit})=>mpGet(
        "https://api.mercadopago.com/preapproval/search?payer_email="+
        encodeURIComponent(payerEmail)+"&limit="+limit+"&offset="+offset),
      fetchOne:id=>mpGet("https://api.mercadopago.com/preapproval/"+
        encodeURIComponent(id))
    });
  }catch(error){
    console.warn("checkout provider attempt needs manual review",
      String((error as Error)?.message||"PROVIDER_REVIEW_PENDING").slice(0,80));
    halt("EXISTING_ATTEMPT_REQUIRES_REVIEW",409);
  }

  const {data:subs,error:subsError}=await admin.from("billing_subscriptions")
    .select("id,user_id,mp_preapproval_id,provider_status,paid_through")
    .eq("user_id",userId).eq("environment","production").limit(101);
  if(subsError)halt("SUBSCRIPTIONS_READ_FAILED",503);
  if(intent.mp_preapproval_id&&intent.mp_preapproval_id!==recovered.id)
    halt("RECOVERY_PROVIDER_ID_CHANGED",409);
  const previous=(subs||[]).filter(x=>x.mp_preapproval_id!==recovered.id);
  if(!priorSubscriptionCheckoutGate(previous).allowed){
    // Previous cancelled, expired contracts are allowed; any live or paid
    // overlapping contract remains a hard stop.
    halt("RECOVERY_PRIOR_SUBSCRIPTION_REQUIRES_REVIEW",409);
  }
  if(!(subs||[]).some(x=>x.mp_preapproval_id===recovered.id)){
    const {error:insertError}=await admin.from("billing_subscriptions").insert({
      user_id:userId,environment:"production",
      mp_preapproval_id:recovered.id,provider_status:"pending",
      access_status:"pending",amount_cents:AMOUNT_CENTS,
      currency:"BRL",paid_through:null
    });
    if(insertError){
      // Includes a concurrent recovery or globally reused subscription ID.
      // Never overwrite the owner or try a new provider creation.
      halt("RECOVERY_LOCAL_SUBSCRIPTION_REQUIRES_REVIEW",409);
    }
  }
  const {data:saved,error:saveError}=await admin.from("billing_checkout_intents")
    .update({
      state:"created",mp_preapproval_id:recovered.id,
      checkout_url:recovered.checkoutUrl,seller_id:PROD_SELLER_ID,
      last_error_code:null,updated_at:new Date().toISOString()
    }).eq("id",intent.id).eq("user_id",userId)
      .eq("state","needs_review").select("id").maybeSingle();
  if(saveError||!saved)halt("RECOVERY_CHECKOUT_SAVE_REQUIRES_REVIEW",409);
  return {state:"pending",checkoutUrl:recovered.checkoutUrl,
          reused:true,recovered:true};
}

async function verifiedSeller() {
  if (PROD_SELLER_ID === FAKE_SELLER_ID) halt("TEST_SELLER_PROHIBITED", 403);
  const me = await mpGet("https://api.mercadolibre.com/users/me");
  if (String(me?.id || "") !== PROD_SELLER_ID) halt("SELLER_ID_MISMATCH", 403);
}

async function markForReview(intentId: string, reason: string) {
  await admin.from("billing_checkout_intents").update({
    state: "needs_review",
    last_error_code: reason.slice(0, 80),
    updated_at: new Date().toISOString()
  }).eq("id", intentId).eq("state", "creating");
}

async function startCheckout(userId: string, userEmail: string) {
  const before = await existingOpenIntent(userId);
  if (before) {
    if(before.state==="needs_review")
      return recoverExistingReview(before,userId,userEmail);
    return resumeExisting(before,userId,userEmail);
  }

  // One cancelled, fully expired subscription can be replaced. Never create
  // another live subscription or charge twice for overlapping paid coverage.
  const { data: linked, error: subscriptionError } = await admin.from("billing_subscriptions")
    .select("mp_preapproval_id,provider_status,paid_through")
    .eq("user_id", userId).eq("environment", "production")
    .limit(101);
  if (subscriptionError) halt("SUBSCRIPTIONS_READ_FAILED", 503);
  const priorGate = priorSubscriptionCheckoutGate(linked || []);
  if (!priorGate.allowed) halt(priorGate.reason, 409);

  // Unique partial index: exactly one open checkout per student and environment,
  // including under concurrent tab requests. No remote call on unique conflict.
  const { data: intent, error: reservationError } = await admin.from("billing_checkout_intents")
    .insert({ user_id: userId, environment: "production", state: "creating",
      terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() })
    .select("id,idempotency_key").single();
  if (reservationError || !intent) {
    const concurrent = await existingOpenIntent(userId);
    if (concurrent) return resumeExisting(concurrent,userId,userEmail);
    halt("CHECKOUT_RESERVATION_FAILED", 409);
  }

  let errorCode = "REMOTE_CREATION_REQUIRES_REVIEW";
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response: Response;
    try {
      response = await fetch("https://api.mercadopago.com/preapproval", {
        method: "POST",
        signal: controller.signal,
      headers: {
        Authorization: "Bearer " + PROD_TOKEN,
        "Content-Type": "application/json",
        "X-Idempotency-Key": String(intent.idempotency_key)
      },
      body: JSON.stringify({
        reason: "Shamatha - assinatura mensal",
        external_reference: "shamatha:production:" + userId + ":" + intent.id,
        payer_email: userEmail,
        auto_recurring: {
          frequency: 1,
          frequency_type: "months",
          transaction_amount: AMOUNT_CENTS / 100,
          currency_id: "BRL"
        },
        back_url: CHECKOUT_BACK_URL,
        status: "pending"
      })
      });
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) {
      errorCode = "MP_CREATE_HTTP_" + response.status;
      halt("PROVIDER_CREATION_REQUIRES_REVIEW", 502);
    }
    const remote = await response.json();
    // The authenticated POST carries the verified student's email and a unique
    // server-generated reference. Its direct response must prove that reference,
    // seller, amount, currency, cadence and pending status. The provider may
    // omit payer_email: this is NOT payment proof and grants no access.
    // Do not depend on the eventually consistent search index before checkout.
    try {
      verifyFreshPendingCheckoutResponse({
        remote,sellerId:PROD_SELLER_ID,userId,intentId:intent.id,payerEmail:userEmail
      });
    }catch(proofError){
      const reason=String((proofError as Error)?.message||"MP_SUBSCRIPTION_PROOF_FAILED");
      errorCode=reason==="INVALID_PROVIDER_CHECKOUT_LINK"?reason:"MP_SUBSCRIPTION_PROOF_FAILED";
      console.warn("checkout creation proof failed",errorCode);
      halt("PROVIDER_CREATION_REQUIRES_REVIEW",502);
    }

    // Preserve the authenticated provider identifier before any further write.
    // The intent remains creating until the local subscription is persisted.
    const {data:recorded,error:recordError}=await admin.from("billing_checkout_intents")
      .update({mp_preapproval_id:remote.id,checkout_url:remote.init_point,
        seller_id:PROD_SELLER_ID,updated_at:new Date().toISOString()})
      .eq("id",intent.id).eq("user_id",userId).eq("state","creating")
      .select("id").maybeSingle();
    if(recordError||!recorded){
      errorCode="LOCAL_REMOTE_ID_SAVE_FAILED";
      halt("CHECKOUT_SAVE_REQUIRES_REVIEW",502);
    }

    // Persist identity link as pending. Only provider-verified invoices may
    // later advance access_status and paid_through via a separate reconciler.
    const { error: subscriptionInsertError } = await admin.from("billing_subscriptions").insert({
      user_id: userId,
      environment: "production",
      mp_preapproval_id: remote.id,
      provider_status: "pending",
      access_status: "pending",
      amount_cents: AMOUNT_CENTS,
      currency: "BRL",
      paid_through: null
    });
    if (subscriptionInsertError) {
      errorCode = "LOCAL_SUBSCRIPTION_LINK_FAILED";
      halt("SUBSCRIPTION_LINK_REQUIRES_REVIEW", 502);
    }

    const { data: savedIntent, error: savedError } = await admin.from("billing_checkout_intents").update({
      state: "created",
      mp_preapproval_id: remote.id,
      checkout_url: remote.init_point,
      seller_id: PROD_SELLER_ID,
      updated_at: new Date().toISOString()
    }).eq("id", intent.id).eq("state", "creating")
      .select("id").maybeSingle();
    if (savedError || !savedIntent) {
      errorCode = "LOCAL_CHECKOUT_SAVE_FAILED";
      halt("CHECKOUT_SAVE_REQUIRES_REVIEW", 502);
    }
    return { state: "pending", checkoutUrl: remote.init_point, reused: false };
  } catch (error) {
    // Timeouts and uncertain provider outcomes must NOT be retried automatically.
    await markForReview(intent.id, errorCode);
    throw error;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.headers.get("Origin") && req.headers.get("Origin") !== ORIGIN) {
    return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
  }
  try {
    if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (PRELAUNCH_CHECKOUT_LOCKED) halt("CHECKOUT_AWAITING_FINAL_LAUNCH", 503);

    // Kill switches checked BEFORE any paid provider request or database write.
    const operational = checkStudentCheckoutGate({
      productionEnabled: PRODUCTION_ENABLED,
      launchApproved: LAUNCH_APPROVED,
      checkoutEnabled: CHECKOUT_ENABLED,
      sellerConfigured: !!PROD_TOKEN && /^\d+$/.test(PROD_SELLER_ID) && PROD_SELLER_ID !== FAKE_SELLER_ID,
      role: "student", isVerifiedEmail: true
    });
    if (!operational.allowed) halt(operational.reason, 503);
    if (!URL_SUPABASE || !SERVICE_KEY) halt("SERVER_NOT_CONFIGURED", 503);

    const { authUser, profile } = await requireStudent(req);
    const { data: exemption, error: exemptError } = await admin.from("billing_exemptions")
      .select("user_id").eq("user_id", authUser.id).maybeSingle();
    if (exemptError) halt("EXEMPTION_READ_FAILED", 503);
    const eligibility = checkStudentCheckoutGate({
      productionEnabled: PRODUCTION_ENABLED,
      launchApproved: LAUNCH_APPROVED,
      checkoutEnabled: CHECKOUT_ENABLED,
      sellerConfigured: !!PROD_TOKEN && /^\d+$/.test(PROD_SELLER_ID) && PROD_SELLER_ID !== FAKE_SELLER_ID,
      role: profile.role,
      isVerifiedEmail: !!authUser.email_confirmed_at,
      administrativeStatus: profile.access_status,
      isExempt: !!exemption
    });
    if (!eligibility.allowed) halt(eligibility.reason, 403);

    // All requests are authenticated and eligibility-gated above.
    // A resumeOnly request can NEVER create a new provider subscription.
    // It may only READ the existing Mercado Pago preapproval and reconcile
    // locally the original checkout attempt previously marked needs_review.
    // Do NOT call startCheckout() from this branch.
    const consent=await req.json().catch(()=>null);
    if(consent?.resumeOnly===true){
      const prior=await existingOpenIntent(authUser.id);
      if(!prior)halt("NO_EXISTING_ATTEMPT",404);
      if(!["created","needs_review"].includes(prior.state))
        halt("EXISTING_ATTEMPT_REQUIRES_REVIEW",409);
      await verifiedSeller();
      const checkout=prior.state==="needs_review"
        ? await recoverExistingReview(prior,authUser.id,String(authUser.email).toLowerCase())
        : await resumeExisting(prior,authUser.id,String(authUser.email).toLowerCase());
      return json({
        productionBillingEnabled:true,amountCents:AMOUNT_CENTS,currency:"BRL",
        ...checkout,reused:true,grantsStudentAccess:false
      });
    }
    // For a NEW contract accept only the versioned explicit user consent;
    // identity, price, beneficiary and seller are server-owned.
    if(consent?.acceptTerms!==true || consent?.termsVersion!==TERMS_VERSION)
      halt("SUBSCRIPTION_TERMS_ACCEPTANCE_REQUIRED", 400);
    await verifiedSeller();
    const checkout = await startCheckout(authUser.id, String(authUser.email).toLowerCase());
    return json({
      productionBillingEnabled: true,
      amountCents: AMOUNT_CENTS,
      currency: "BRL",
      ...checkout,
      grantsStudentAccess: false
    });
  } catch (error) {
    const status = Number((error as { status?: number })?.status || 500);
    if (status >= 500) console.error("student checkout blocked or failed", String((error as Error).message || error));
    return json({ error: status >= 500
      ? "CHECKOUT_UNAVAILABLE_CONTACT_EDITOR"
      : String((error as Error).message || "INVALID_REQUEST") }, status);
  }
});
