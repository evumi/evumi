import {
  Bell,
  BellRing,
  Hash,
  Mail,
  MessageCircle,
  MessageSquare,
  Send,
  Webhook,
} from "lucide-react";
import * as m from "@evumi/i18n/messages";
import type { NotificationProvider } from "@evumi/shared";
import { notificationStatus } from "./notification-forms";

export function ProviderIcon({ provider }: { provider: NotificationProvider }) {
  const Icon = {
    telegram: Send,
    feishu: MessageSquare,
    bark: Bell,
    webhook: Webhook,
    email: Mail,
    honk: BellRing,
    slack: Hash,
    discord: MessageCircle,
  }[provider];
  return <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />;
}

export const providerName = (provider: NotificationProvider) =>
  ({
    telegram: "Telegram",
    feishu: m.notification_provider_feishu(),
    bark: "Bark",
    webhook: "Webhook",
    email: m.notification_provider_email(),
    honk: "Honk",
    slack: "Slack",
    discord: "Discord",
  })[provider];

export const ruleKindLabel = (kind: string) =>
  ({
    daily: m.notification_daily(),
    weekly: m.notification_weekly(),
    monthly: m.notification_monthly(),
    threshold: m.notification_threshold(),
    change: m.notification_change(),
    event: m.notification_event(),
    anomaly: m.anomaly_kind(),
  })[kind] ?? kind;

export function NotificationStatus({ status }: { status: string }) {
  const color = ["active", "accepted"].includes(status)
    ? "bg-success"
    : ["failed", "ambiguous"].includes(status)
      ? "bg-destructive"
      : ["queued", "sending", "retrying"].includes(status)
        ? "bg-primary"
        : "bg-muted-foreground/50";
  const labels = notificationStatus();
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap text-xs">
      <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${color}`} />
      {labels[status as keyof typeof labels] ?? status}
    </span>
  );
}
