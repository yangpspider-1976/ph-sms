import Link from "next/link";
import { Button, Field, Input } from "@/components/ui";
import { getDictionary } from "@/i18n/server";
import { requestPasswordReset, resetPassword } from "@/server/actions/auth";

export const metadata = { referrer: "no-referrer" as const };

export default async function ResetPasswordPage({ searchParams }: {
  searchParams: Promise<{ token?: string; sent?: string; invalid?: string; short?: string }>;
}) {
  const t = await getDictionary();
  const { token, sent, invalid, short } = await searchParams;
  const recovery = t.auth.recovery;
  return (
    <section className="w-full max-w-md space-y-5">
      <h1 className="text-2xl font-bold">{recovery.heading}</h1>
      {invalid ? <p role="alert">{recovery.invalid}</p> : null}
      {sent ? <p role="status">{recovery.sent}</p> : (
        <form action={token ? resetPassword : requestPasswordReset} className="space-y-4">
          {token ? <>
            <input type="hidden" name="token" value={token} />
            <Field label={recovery.password} htmlFor="password" error={short ? t.serverText.passwordTooShort : undefined}>
              <Input type="password" id="password" name="password" autoComplete="new-password" minLength={12} maxLength={200} required />
            </Field>
          </> : (
            <Field label={t.bulk.email} htmlFor="email">
              <Input type="email" id="email" name="email" autoComplete="email" required />
            </Field>
          )}
          <Button type="submit">{token ? recovery.save : recovery.request}</Button>
        </form>
      )}
      <Link href="/login" className="block text-brand-700 underline">{t.verifyEmail.backToLogin}</Link>
    </section>
  );
}
