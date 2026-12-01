import { Building2, Globe, LayoutDashboard, Palette, Shield } from "lucide-react";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME ?? "GuardOps";

export default async function Landing() {
  const t = await getTranslations("landing");
  const links = [
    { href: "/home", label: t("agency"), icon: LayoutDashboard },
    { href: "/portal", label: t("client"), icon: Building2 },
    { href: "/platform", label: t("platform"), icon: Globe },
    { href: "/dev/ui", label: t("uiKit"), icon: Palette },
  ];
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-6 p-6">
      <div className="flex items-center gap-3 text-2xl font-bold [&_svg]:size-8">
        <Shield className="text-primary" aria-hidden />
        {APP_NAME}
      </div>
      <div>
        <h1 className="text-3xl font-bold">{t("title")}</h1>
        <p className="mt-1 text-muted-foreground">{t("body")}</p>
      </div>
      <ul className="grid gap-3">
        {links.map(({ href, label, icon: Icon }) => (
          <li key={href}>
            <Link
              href={href}
              className="flex h-16 items-center gap-4 rounded-lg border bg-card px-5 text-lg font-semibold shadow-sm hover:bg-muted [&_svg]:size-6"
            >
              <Icon className="text-primary" aria-hidden />
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </main>
  );
}
