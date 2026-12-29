"use client";

import NextLink, { useLinkStatus } from "next/link";
import { useEffect, useState, type ComponentProps } from "react";
import { isStaticPage } from "@/lib/routes";

type Props = Omit<ComponentProps<typeof NextLink>, "href"> & {
  href: string;
  /** 자체 진행 표시(PendingLinkLabel)가 있는 링크는 끈다. */
  dimWhenPending?: boolean;
};

/**
 * 앱 안 이동 링크 — `next/link` 직접 사용은 린트가 막는다.
 * 정적 화면(`lib/routes.ts` STATIC_PAGES)만 미리 읽는다: 서버가 매번 그리는 화면을 미리 읽으면 누르지 않아도 함수가 켜진다.
 * 미리 읽지 않는 링크는 누른 뒤 응답이 올 때까지 옅어진다(PendingLinkLabel 과 같은 옅기, 글자 opacity 전환은 iOS 잔상이라 바로 바꾼다).
 */
export default function Link({ href, prefetch, className, dimWhenPending = true, children, ...rest }: Props) {
  const [pending, setPending] = useState(false);
  if (isStaticPage(href)) {
    return (
      <NextLink {...rest} href={href} prefetch={prefetch} className={className}>
        {children}
      </NextLink>
    );
  }
  return (
    <NextLink
      {...rest}
      href={href}
      prefetch={prefetch ?? false}
      data-pending={pending || undefined}
      className={dimWhenPending ? `${className ?? ""} data-pending:opacity-40 data-pending:transition-none` : className}
    >
      {children}
      {dimWhenPending && <PendingProbe onChange={setPending} />}
    </NextLink>
  );
}

/** useLinkStatus 는 Link 의 자손에서만 읽힌다 — 화면에는 아무것도 그리지 않는다. */
function PendingProbe({ onChange }: { onChange: (pending: boolean) => void }) {
  const { pending } = useLinkStatus();
  useEffect(() => onChange(pending), [pending, onChange]);
  return null;
}
