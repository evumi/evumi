import { useEffect, useState, type FormEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { authClient } from "@evumi/auth/client";
import { Button } from "@evumi/ui/components/button";
import { ErrorState } from "@evumi/ui";
import { Input } from "@evumi/ui/components/input";
import { Label } from "@evumi/ui/components/label";
import { Eye, EyeOff, ArrowRight, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { EmailOtpForm } from "./email-otp-form";
import { EvumiBrand } from "../../components/evumi-brand";
export function AuthPage({
  mode = "login",
  onSuccess,
}: {
  mode?: "login" | "register";
  onSuccess?: () => void;
}) {
  const [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [name, setName] = useState(""),
    [visible, setVisible] = useState(false),
    [passwordMode, setPasswordMode] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [oauthSearch,setOauthSearch] = useState("");
  useEffect(()=>{if(window.location.search.includes("client_id="))setOauthSearch(window.location.search);},[]);
  const navigate = useNavigate(),
    client = useQueryClient(),
    register = mode === "register";
  const config = useQuery({
    queryKey: ["public-config"],
    queryFn: () => api<{ allowSignup: boolean; emailOtp: boolean }>("/api/public-config"),
  });
  async function complete(data: unknown) {
    const result = data as { redirect?: boolean; url?: string } | null;
    if (result?.redirect && typeof result.url === "string") { window.location.assign(result.url); return; }
    client.removeQueries({ queryKey: ["site-access"] });
    await client.invalidateQueries({ queryKey: ["workspace"] });
    if (onSuccess) onSuccess(); else await navigate({ to: "/sites" });
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = register
        ? await authClient.signUp.email({ name, email, password })
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        setError(
          result.error.code === "INVALID_EMAIL_OR_PASSWORD"
            ? "邮箱或密码不正确，请重试。"
            : result.error.code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"
              ? "此邮箱已注册，请直接登录。"
              : result.error.message || "操作失败，请重试。",
        );
      } else {
        await complete(result.data);
      }
    } catch {
      setError("暂时无法连接，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-surface px-5 pb-12 pt-14 sm:pt-[12vh]">
      <main className="mx-auto w-full max-w-[360px]">
        <Link
          to="/sites"
          aria-label="Evumi 首页"
          className="mx-auto flex w-fit items-center gap-2 text-2xl font-semibold tracking-tight"
        >
          <EvumiBrand large />
        </Link>
        <h1 className="mt-9 text-center text-2xl font-semibold tracking-tight">
          {register ? "创建你的账户" : "登录你的账户"}
        </h1>
        {register && (
          <p className="mt-3 text-center text-sm text-muted-foreground">
            一个账户，管理你的站点与团队。
          </p>
        )}
        {register && config.error ? (<div className="mt-8"><ErrorState error={config.error} retry={()=>void config.refetch()}/></div>) : register && !config.isPending && !config.data?.allowSignup ? (
          <div className="mt-9 space-y-5 text-center">
            <p className="text-sm leading-6 text-muted-foreground">
              此实例暂未开放注册。请联系管理员获取账户。
            </p>
            <Button asChild className="h-11 w-full">
              <Link to="/login">返回登录</Link>
            </Button>
          </div>
        ) : config.data?.emailOtp && (!passwordMode || register) ? (
          <EmailOtpForm register={register} onSuccess={complete} />
        ) : (
          <form className="mt-8 space-y-5" onSubmit={submit}>
            {register && (
              <div className="space-y-2">
                <Label htmlFor="auth-name">姓名</Label>
                <Input
                  autoFocus
                  id="auth-name"
                  autoComplete="name"
                  placeholder="你的姓名"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  required
                  maxLength={100}
                  className="h-12 rounded-xl"
                />
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="auth-email">邮箱</Label>
              <Input
                autoFocus={!register}
                id="auth-email"
                type="email"
                autoComplete="username"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                className="h-12 rounded-xl"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="auth-password">密码</Label>
              <div className="relative">
                <Input
                  id="auth-password"
                  type={visible ? "text" : "password"}
                  autoComplete={register ? "new-password" : "current-password"}
                  minLength={register ? 12 : undefined}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="h-12 rounded-xl pr-12"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0.5 top-0.5 size-11 text-muted-foreground"
                  aria-label={visible ? "隐藏密码" : "显示密码"}
                  aria-pressed={visible}
                  onClick={() => setVisible((v) => !v)}
                >
                  {visible ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  )}
                </Button>
              </div>
              {register && (
                <p className="text-xs text-muted-foreground">至少 12 个字符</p>
              )}
            </div>
            {error && (
              <p role="alert" className="text-sm leading-6 text-destructive">
                {error}
              </p>
            )}
            <Button
              type="submit"
              size="48"
              className="mt-2 w-full"
              aria-busy={busy}
              iconRight={busy ? <Loader2 className="animate-spin"/> : <ArrowRight/>}
              disabled={busy || (register && !config.data?.allowSignup)}
            >
              {busy
                ? register
                  ? "正在创建…"
                  : "正在登录…"
                : register
                  ? "创建账户"
                  : "登录"}
            </Button>
          </form>
        )}
        {!register && config.data?.emailOtp && <div className="mt-4 text-center"><Button variant="ghost" size="36" onClick={() => { setPasswordMode(value => !value); setError(""); }}>{passwordMode ? "使用邮箱验证码登录" : "使用已有密码登录"}</Button></div>}
        <p className="mt-7 text-center text-sm text-muted-foreground">
          {register ? (
            <>
              已有账户？{" "}
              <Link to={"/login" + oauthSearch} className="text-primary hover:underline">
                登录
              </Link>
            </>
          ) : config.data?.allowSignup ? (
            <>
              初次使用？{" "}
              <Link to={"/register" + oauthSearch} className="text-primary hover:underline">
                创建账户
              </Link>
            </>
          ) : (
            <>账户由此实例的管理员管理</>
          )}
        </p>
      </main>
    </div>
  );
}
