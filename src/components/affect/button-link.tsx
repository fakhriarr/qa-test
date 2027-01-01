import Link, { type LinkProps } from "next/link";
import type { ComponentProps, ReactNode } from "react";
import { ButtonStyles, type ButtonProps } from "@/components/affect/button";

/** affectUI's Button only renders <button>; this gives navigation the same look. `reload` leaves through a full page load instead of next/link. */
export function ButtonLink({ variant = "primary", size = "md", icon, reload = false, prefetch, className, children, ...rest }: Omit<ComponentProps<"a">, "href"> & Pick<LinkProps, "prefetch"> &
  Pick<ButtonProps, "variant" | "size"> & { href: string; icon?: ReactNode; reload?: boolean }) {
  const shared = {
    className: ["ui-buttonc", className].filter(Boolean).join(" "),
    "data-variant": variant,
    "data-size": size,
    "data-icon-left": icon ? true : undefined,
  };
  const content = (
    <>
      {icon && <span className="ui-buttonc__icon" aria-hidden="true">{icon}</span>}
      <span className="ui-buttonc__label">{children}</span>
    </>
  );
  return (
    <>
      <ButtonStyles />
      {reload ? <a {...rest} {...shared}>{content}</a> : <Link {...rest} {...shared} prefetch={prefetch}>{content}</Link>}
    </>
  );
}
