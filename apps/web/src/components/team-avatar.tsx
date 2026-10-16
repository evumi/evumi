import { Avatar, AvatarFallback, AvatarImage } from "@evumi/ui/components/avatar";
export function TeamAvatar({ name, logo, large = false }: { name: string; logo?: string | null; large?: boolean }) {
  return <Avatar className={large ? "size-12 rounded-md" : "size-5 rounded-sm"}>
    {logo?.startsWith("https://") && <AvatarImage src={logo} alt="" referrerPolicy="no-referrer" className="object-contain" />}
    <AvatarFallback className={`rounded-none bg-muted font-medium ${large ? "text-lg" : "text-[10px]"}`}>{Array.from(name.trim())[0]?.toUpperCase() || "T"}</AvatarFallback>
  </Avatar>;
}
