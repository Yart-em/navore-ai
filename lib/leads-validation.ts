import { z } from "zod";

/**
 * Shared validation for /api/leads and its tests. The pricing popup's one job
 * is a call-back we can prepare for: a real name, a desk to research, a phone
 * we can dial, and a work email that proves the desk exists. Freemail proves
 * nothing, so it is rejected before it ever reaches the database.
 */

export const FREEMAIL_DOMAINS: readonly string[] = [
  // global
  "gmail.com", "googlemail.com", "yahoo.com", "ymail.com", "outlook.com", "hotmail.com",
  "live.com", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "pm.me", "zoho.com", "mail.com", "gmx.com", "gmx.net", "gmx.de",
  "fastmail.com", "tutanota.com", "tuta.io", "hey.com", "yandex.com", "yandex.ru",
  // RU/UA — the segment hunts here
  "mail.ru", "bk.ru", "inbox.ru", "list.ru", "ukr.net", "i.ua", "meta.ua",
  // EU freemail
  "web.de", "t-online.de", "orange.fr", "free.fr", "libero.it", "virgilio.it",
  "wp.pl", "o2.pl", "onet.pl", "interia.pl", "abv.bg", "centrum.cz", "seznam.cz",
  "terra.com.br", "uol.com.br", "bol.com.br",
  // APAC
  "qq.com", "foxmail.com", "163.com", "126.com", "139.com", "sina.com", "sohu.com",
  "aliyun.com", "naver.com", "daum.net", "hanmail.net",
  // disposable-ish
  "tempmail.com", "guerrillamail.com", "mailinator.com", "10minutemail.com",
];

/** Exact-domain or subdomain match (foo.mail.ru counts as mail.ru). */
export function isFreemail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = email.slice(at + 1).toLowerCase();
  return FREEMAIL_DOMAINS.some((d) => domain === d || domain.endsWith("." + d));
}

export const LeadBody = z.object({
  plan: z.enum(["monthly", "yearly"]),
  name: z.string().trim().min(2).max(120),
  company: z.string().trim().min(2).max(160),
  // full international format: + then 6–15 digits (E.164 without the strictness)
  phone: z.string().trim().regex(/^\+[1-9]\d{5,14}$/, "phone must carry a country code"),
  email: z.string().trim().email().max(160),
  // honeypot — real users never see this field; the route pretends success
  // and stores nothing when a bot fills it (a 400 would teach the bot)
  website: z.string().max(200).optional(),
});
export type LeadBody = z.infer<typeof LeadBody>;
