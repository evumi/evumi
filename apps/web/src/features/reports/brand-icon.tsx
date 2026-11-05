import * as m from "@evumi/i18n/messages";
import { Globe, Link2, Mail, Monitor, Smartphone, Tablet } from "lucide-react";
import { useState } from "react";
import { brandAsset, isInAppBrowser } from "./brand-assets";
export function BrandIcon({
  name,
  kind,
  assetUrl,
}: {
  name: string;
  assetUrl?: (file: string) => string | undefined;
  kind: "source" | "browser" | "os" | "device";
}) {
  const [failedSrc, setFailedSrc] = useState<string>();
  if (kind === "device") {
    const Icon = name.toLowerCase() === "desktop" ? Monitor : name.toLowerCase() === "mobile" ? Smartphone : name.toLowerCase() === "tablet" ? Tablet : Globe;
    return <Icon className="size-[18px] shrink-0 text-muted-foreground" />;
  }
  if (!name) {
    const Icon = kind === "source" ? Link2 : Globe;
    return <Icon className="size-4 shrink-0 text-muted-foreground" />;
  }
  const asset = brandAsset(kind, name);
  const src = asset ? (assetUrl ? assetUrl(asset.file) : "/icons/brands/" + asset.file) : undefined;
  if (asset && src && failedSrc !== asset.file)
    return (
      <img
        alt=""
        src={src}
        width={18}
        height={18}
        draggable={false}
        title={kind === "browser" && isInAppBrowser(name) ? m.value_in_app_browser_45bcc1({p0: name}) : name}
        onError={() => setFailedSrc(asset.file)}
        className={`size-[18px] shrink-0 select-none object-contain ${asset.monochrome ? "brightness-0" : ""} ${asset.invertInDark ? "dark:brightness-0 dark:invert" : ""}`}
        loading="lazy"
      />
    );
  if (/newsletter|email|mail/i.test(name))
    return <Mail className="size-4 shrink-0 text-muted-foreground" />;
  if (kind === "browser" && name === "Mobile App")
    return <Smartphone className="size-[18px] shrink-0 text-muted-foreground" />;
  return <Globe className="size-4 shrink-0 text-muted-foreground" />;
}
