import * as m from "@evumi/i18n/messages";
import { useEffect, useState } from "react";
import { Check, Monitor, Moon, Settings2, Sun } from "lucide-react";
import { Button } from "@evumi/ui/components/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@evumi/ui/components/dropdown-menu";

export type ThemePreference = "light" | "dark" | "system";

const THEME_EVENT = "evumi-theme-change";

export function readThemePreference(): ThemePreference {
	if (typeof window === "undefined") return "system";
	try {
		const stored =
			localStorage.getItem("evumi-theme") || localStorage.getItem("mizu-theme");
		if (stored === "light" || stored === "dark") return stored;
	} catch {}
	return "system";
}

export function applyThemePreference(preference: ThemePreference) {
	if (typeof window === "undefined") return;
	try {
		if (preference === "system") {
			localStorage.removeItem("evumi-theme");
			localStorage.removeItem("mizu-theme");
		} else {
			localStorage.setItem("evumi-theme", preference);
			localStorage.removeItem("mizu-theme");
		}
	} catch {}
	const dark =
		preference === "dark" ||
		(preference === "system" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches);
	document.documentElement.classList.toggle("dark", dark);
	window.dispatchEvent(new Event(THEME_EVENT));
}

export function useThemePreference() {
	const [preference, setPreference] = useState<ThemePreference>("system");

	useEffect(() => {
		const sync = () => setPreference(readThemePreference());
		sync();
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const applyFromStorage = (event: StorageEvent) => {
			if (event.key !== null && event.key !== "evumi-theme" && event.key !== "mizu-theme") return;
			const next = readThemePreference();
			setPreference(next);
			const dark = next === "dark" || (next === "system" && media.matches);
			document.documentElement.classList.toggle("dark", dark);
		};
		const onMediaChange = () => {
			if (readThemePreference() === "system") {
				document.documentElement.classList.toggle("dark", media.matches);
			}
		};
		window.addEventListener(THEME_EVENT, sync);
		window.addEventListener("storage", applyFromStorage);
		media.addEventListener("change", onMediaChange);
		return () => {
			window.removeEventListener(THEME_EVENT, sync);
			window.removeEventListener("storage", applyFromStorage);
			media.removeEventListener("change", onMediaChange);
		};
	}, []);

	return [preference, applyThemePreference] as const;
}

const themeOptions: readonly {
	value: ThemePreference;
	icon: typeof Sun;
	english: string;
	label: () => string;
}[] = [
	{ value: "light", icon: Sun, english: "Light", label: () => m.theme_light() },
	{ value: "dark", icon: Moon, english: "Dark", label: () => m.theme_dark() },
	{
		value: "system",
		icon: Monitor,
		english: "System",
		label: () => m.theme_system(),
	},
];

function ThemeItems({ english = false }: { english?: boolean }) {
	const [preference, setTheme] = useThemePreference();
	return (
		<>
			{themeOptions.map(({ value, icon: Icon, english: enLabel, label }) => (
				<DropdownMenuItem
					key={value}
					className="evumi-menu-row"
					role="menuitemradio"
					aria-checked={preference === value}
					data-current={preference === value}
					onSelect={() => setTheme(value)}
				>
					<Icon />
					<span>{english ? enLabel : label()}</span>
					{preference === value ? <Check className="text-primary" /> : <span />}
				</DropdownMenuItem>
			))}
		</>
	);
}

export function ThemeSubmenu() {
	return (
		<DropdownMenuSub>
			<DropdownMenuSubTrigger className="evumi-menu-row">
				<Settings2 className="size-4 text-muted-foreground" />
				<span>{m.appearance()}</span>
			</DropdownMenuSubTrigger>
			<DropdownMenuSubContent className="w-44">
				<ThemeItems />
			</DropdownMenuSubContent>
		</DropdownMenuSub>
	);
}

export function ThemeSwitcher({ english = false }: { english?: boolean }) {
	const [preference] = useThemePreference();
	const Icon =
		preference === "dark" ? Moon : preference === "light" ? Sun : Monitor;
	const label = english ? "Appearance" : m.appearance();
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon"
					aria-label={label}
					className="size-11 sm:size-9"
				>
					<Icon className="size-4" aria-hidden="true" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-44">
				<ThemeItems english={english} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
