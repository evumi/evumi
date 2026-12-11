// Compile-time view of the few React Native APIs the SDK reads. The application's own
// react-native package supplies the implementation; this file is not published.
declare module "react-native" {
  export const AppState: {
    currentState: string | null | undefined;
    addEventListener(type: "change", listener: (state: string) => void): { remove(): void } | undefined;
  };
  export const Platform: {
    OS: string;
    Version: string | number;
    isPad?: boolean;
    constants?: { Release?: string | number; osVersion?: string | number } | null;
  };
  export const Dimensions: {
    get(dimension: "screen" | "window"): { width: number; height: number };
  };
}
