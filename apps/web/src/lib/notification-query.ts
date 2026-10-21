import {
  createStandardSchemaV1,
  parseAsString,
  parseAsStringLiteral,
  useQueryStates,
} from "nuqs";
import { tableQueryParsers } from "./table-query";
export const notificationQueryParsers = {
  ...tableQueryParsers,
  tab: parseAsStringLiteral([
    "channels",
    "rules",
    "deliveries",
  ] as const).withDefault("channels"),
  sort: parseAsStringLiteral([
    "name",
    "status",
    "createdAt",
    "updatedAt",
  ] as const),
  direction: parseAsStringLiteral(["asc", "desc"] as const),
  status: parseAsString.withDefault(""),
};

export const useNotificationQuery = () => {
  const [state, setState] = useQueryStates(notificationQueryParsers, {
    history: "push",
    clearOnDefault: true,
    scroll: false,
  });
  return [
    {
      ...state,
      sort:
        state.tab === "deliveries" && (!state.sort || state.sort === "name")
          ? ("createdAt" as const)
          : state.sort ?? "name",
      direction: state.direction ?? (state.tab === "deliveries" ? "desc" : "asc"),
    },
    setState,
  ] as const;
};

export const agentQueryParsers = {
  ...tableQueryParsers,
  sort: parseAsStringLiteral([
    "name",
    "createdAt",
    "expiresAt",
    "lastUsedAt",
  ] as const).withDefault("createdAt"),
  direction: parseAsStringLiteral(["asc", "desc"] as const).withDefault("desc"),
};
export const useAgentQuery = () =>
  useQueryStates(agentQueryParsers, {
    history: "push",
    clearOnDefault: true,
    scroll: false,
  });

export const validateNotificationSearch = createStandardSchemaV1(
  {
    ...notificationQueryParsers,
    sort: parseAsStringLiteral([
      "name",
      "status",
      "createdAt",
      "updatedAt",
      "expiresAt",
      "lastUsedAt",
    ] as const),
  },
  { partialOutput: true },
);
