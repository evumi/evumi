import { Globe, Link2, Mail, Monitor, Smartphone, Tablet, MessagesSquare } from "lucide-react";
import assets from "../../../public/icons/brands/sources.json";
export function BrandIcon({
  name,
  kind,
}: {
  name: string;
  kind: "source" | "browser" | "os" | "device";
}) {
  if (kind === "device") {
    const Icon = name.toLowerCase() === "desktop" ? Monitor : name.toLowerCase() === "mobile" ? Smartphone : name.toLowerCase() === "tablet" ? Tablet : Globe;
    return <Icon className="size-[18px] shrink-0 text-muted-foreground" />;
  }
  if (!name) {
    const Icon = kind === "source" ? Link2 : Globe;
    return <Icon className="size-4 shrink-0 text-muted-foreground" />;
  }
  const normalized = name
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.com$/, "")
    .replaceAll(" ", "-");
  const key = (kind === "browser" ? "browser-" : kind === "os" ? "os-" : "") + normalized;
  if (kind === "browser" && normalized === "wecom") return <MessagesSquare className="size-[18px] shrink-0 text-muted-foreground" />;
  const asset =
    assets[key as keyof typeof assets] ||
    assets[normalized as keyof typeof assets];
  if (asset)
    return (
      <img
        alt=""
        src={"/icons/brands/" + asset.file}
        width={18}
        height={18}
        className={`size-[18px] shrink-0 object-contain ${["github", "macos", "tiktok", "douyin"].includes(normalized) ? "dark:brightness-0 dark:invert" : ""}`}
        loading="lazy"
      />
    );
  if (/newsletter|email|mail/i.test(name))
    return <Mail className="size-4 shrink-0 text-muted-foreground" />;
  return <Globe className="size-4 shrink-0 text-muted-foreground" />;
}
