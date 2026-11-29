"use client";

import { useEffect, useState } from "react";
import { useBranding } from "@/components/branding-provider";
import { LanguageSelector } from "@/components/language-selector";
import type { AuthShellProps } from "./types";

export function AuthShell({
  compact = false,
  icon: Icon,
  title,
  description,
  children,
  footer,
  steps,
}: AuthShellProps) {
  const branding = useBranding();
  const [iconUrl, setIconUrl] = useState(branding.iconUrl);
  const [iconFailed, setIconFailed] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- The asynchronous branding provider can replace the logo after hydration.
    setIconUrl(branding.iconUrl);
    setIconFailed(false);
  }, [branding.iconUrl]);

  return (
    <div data-auth-compact={compact ? "" : undefined} className={compact
      ? "flex min-h-dvh items-center justify-center bg-[#f1f4fa] px-4 py-8 text-neutral-900"
      : "min-h-dvh bg-[#f1f4fa] px-4 py-6 text-neutral-900 sm:px-6 lg:flex lg:items-center lg:px-10 lg:py-10"}>
      <main className={compact
        ? "w-full max-w-sm rounded-3xl border border-neutral-200 bg-white p-6 shadow-sm sm:p-8"
        : "mx-auto grid w-full max-w-6xl overflow-hidden rounded-4xl bg-white lg:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]"}>
        <section className={compact ? "flex flex-col" : "flex flex-col p-7 sm:p-10 lg:p-14"}>
          <div className="flex items-center gap-2">
            <span className="flex items-center justify-center overflow-hidden">
              {iconFailed ? (
                <Icon className="h-8 w-8 text-blue-600" />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element -- Load the small login branding icon directly, including its native onError fallback.
                <img
                  width={32} height={32}
                  src={iconUrl}
                  onError={() => {
                    if (iconUrl !== "/icon-96.png?v=2") setIconUrl("/icon-96.png?v=2");
                    else setIconFailed(true);
                  }}
                  alt=""
                  className="h-8 w-8 object-contain"
                />
              )}
            </span>
            <span className="truncate text-md font-semibold text-neutral-800">
              {branding.appName}
            </span>
          </div>

          <div className={compact ? "mt-6" : "mt-2 lg:mt-8"}>
            <h1 className={compact ? "text-2xl font-medium text-neutral-950" : "max-w-md text-xl font-medium leading-tight tracking-tight text-neutral-950 sm:text-4xl"}>
              {title}
            </h1>
            {description && (
              <p className={compact ? "mt-2 text-sm leading-6 text-neutral-600" : "mt-5 max-w-md text-base leading-7 text-neutral-600"}>
                {description}
              </p>
            )}
          </div>
        </section>

        <section className={compact ? "mt-6 min-w-0" : "flex min-w-0 flex-col justify-center p-7 sm:p-10 lg:p-14"}>
          {steps && (
            <div className="mb-7 flex flex-wrap gap-2 text-xs font-semibold">
              {steps.map((step, index) => (
                <span key={step.label} className="flex items-center gap-2">
                  <span
                    className={
                      step.active ? "text-blue-700" : "text-neutral-400"
                    }
                  >
                    {index + 1} {step.label}
                  </span>
                  {index < steps.length - 1 && (
                    <span className="text-neutral-300">/</span>
                  )}
                </span>
              ))}
            </div>
          )}
          <div className="w-full">{children}</div>
          {!compact && <div className="mt-8 max-w-48">
            <LanguageSelector />
          </div>}
          {/* Compact screens (login, MFA) still let a visitor switch language before signing in. */}
          {compact && <div className="mt-5 flex justify-center">
            <LanguageSelector variant="text" />
          </div>}
          {footer && (
            <div className="mt-8 text-sm font-medium text-blue-700">
              {footer}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
