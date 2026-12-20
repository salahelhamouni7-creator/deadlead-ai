
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const started = Date.now();
  try {
    const body = await req.json();
    const {
      user_id, webhook_secret, lead_name, lead_email = "", lead_phone = "",
      last_inquiry = "Previous quote request", days_cold = 90, estimated_value = 1500,
      industry = "", angle = "9-word-checkin", send_email = true
    } = body;

    if (!user_id || !webhook_secret || !lead_name) {
      return json({ error: "Missing required fields (user_id, webhook_secret, lead_name)" }, 400);
    }

    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: profile, error: pErr } = await sb
      .from("profiles")
      .select("*")
      .eq("id", user_id)
      .eq("webhook_secret", webhook_secret)
      .single();

    if (pErr || !profile) return json({ error: "Invalid workspace credentials" }, 401);
    if (profile.plan === "free" && (profile.revivals_used || 0) >= (profile.revivals_limit || 10)) {
      return json({ error: "Free trial limit reached (10/10). Upgrade to Pro for unlimited lead revivals." }, 403);
    }

    const biz = profile.business_name || "Our Team";
    const sender = profile.sender_name || "Alex";
    const ind = industry || profile.industry || "Home Services";
    const offer = profile.offer_hook || "Free 15-minute re-quote & priority slot this week";
    const link = profile.booking_link ? ` Book here: ${profile.booking_link}` : "";

    let ai = {
      sms_1: `Hi ${lead_name}, it's ${sender} at ${biz}. Are you still looking to get help with ${last_inquiry}? Reply STOP to opt out.`,
      email_subject: `Still looking into ${last_inquiry}?`,
      email_body: `Hi ${lead_name},\n\nHope you've been well! I noticed we chatted about "${last_inquiry}" roughly ${days_cold} days ago and never closed the loop.\n\nWe just opened a few spots this week and I'd love to offer you: ${offer}.${link}\n\nJust hit reply if it's still on your radar — totally fine if plans changed!\n\nBest,\n${sender}\n${biz}`,
      followup_sms: `Hey ${lead_name}, quick bump — still have a priority slot open this week at ${biz} if you want an updated quote. Reply STOP to opt out.`,
      breakup_email: `Hi ${lead_name},\n\nI haven't heard back, so I'll assume you're all set on "${last_inquiry}" for now. I'll close your file so I don't bug you — feel free to reach out anytime if you ever need us!\n\nBest,\n${sender}\n${biz}`
    };

    const geminiKey = (Deno.env.get("GEMINI_API_KEY") || "").trim().replace(/^aiza/i, "AIza");
    if (geminiKey) {
      const prompt = `You are an elite B2B dead-lead reactivation copywriter. Return ONLY valid JSON with keys: sms_1, email_subject, email_body, followup_sms, breakup_email.
Context:
- Lead Name: ${lead_name}
- Business: ${biz} (${ind}), Sender: ${sender}
- Original Inquiry: ${last_inquiry} (${days_cold} days ago, est. value $${estimated_value})
- Reactivation Angle: ${angle}
- Offer Hook: ${offer}${link}
Rules:
- sms_1: ultra-conversational Day 1 SMS under 160 chars, MUST end with "Reply STOP to opt out."
- email_subject: casual 3-6 words, feels like a human check-in, no spammy caps.
- email_body: concise 60-90 word personalized Day 1 email.
- followup_sms: friendly Day 3 bump under 150 chars, end with "Reply STOP to opt out."
- breakup_email: polite 45-65 word Day 7 "closing your file" email.`;

      try {
        const gRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: "application/json", temperature: 0.7 }
            })
          }
        );
        if (gRes.ok) {
          const gData = await gRes.json();
          const raw = gData?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed.sms_1 && parsed.email_body) ai = { ...ai, ...parsed };
          }
        }
      } catch (_) { /* keep clean fallback */ }
    }

    let emailSent = false;
    let resendStatus = "";
    const resendKey = (Deno.env.get("RESEND_API_KEY") || "").trim().replace(/^Re_/i, "re_");
    if (send_email && lead_email && lead_email.includes("@") && resendKey) {
      try {
        const rRes = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "DeadLead AI <onboarding@resend.dev>",
            to: [lead_email.trim()],
            subject: ai.email_subject,
            text: ai.email_body
          })
        });
        emailSent = rRes.ok;
        if (!rRes.ok) resendStatus = await rRes.text();
      } catch (e) { emailSent = false; resendStatus = String(e); }
    }

    const responseMs = Date.now() - started;
    const { data: saved, error: iErr } = await sb.from("dead_leads").insert({
      user_id, lead_name, lead_email, lead_phone, last_inquiry,
      days_cold: Number(days_cold) || 90,
      estimated_value: Number(estimated_value) || 1500,
      industry: ind, angle, status: "revived",
      ai_sms_1: ai.sms_1, ai_email_subject: ai.email_subject, ai_email_body: ai.email_body,
      ai_followup_sms: ai.followup_sms, ai_breakup_email: ai.breakup_email,
      email_sent: emailSent, response_ms: responseMs
    }).select().single();

    if (iErr) return json({ error: iErr.message }, 500);

    await sb.from("profiles")
      .update({ revivals_used: (profile.revivals_used || 0) + 1 })
      .eq("id", user_id);

    return json({ ok: true, lead: saved, email_sent: emailSent, resend_status: resendStatus, response_ms: responseMs });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
