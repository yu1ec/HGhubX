import type { CSSProperties } from "react";
import { tr } from "../../i18n";

/** CSS materials keep the native WebView lightweight; no canvas or render loop. */
export function LiquidIndicator() {
  return <span className="ios-liquid-fill" />;
}

export function Loader({
  className = "",
  label = tr("shared.loading"),
  style,
}: {
  className?: string;
  label?: string;
  style?: CSSProperties;
}) {
  return <span role="status" aria-label={label} className={`ios-loader ${className}`} style={style} />;
}
