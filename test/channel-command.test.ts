import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Command } from "commander";
import type { CliContext } from "../src/cli/context.ts";
import { registerChannelCommand } from "../src/cli/channel-command.ts";

function createContext(info?: { channel?: Record<string, unknown>; error?: string }) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = {
    api: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "conversations.info") {
        if (info?.error) {
          throw new Error(info.error);
        }
        return {
          channel: info?.channel ?? {
            id: params.channel,
            name: "general",
            is_archived: true,
            is_private: false,
            is_im: false,
            is_mpim: false,
            topic: { value: "A topic", creator: "U123" },
            purpose: { value: "" },
            latest: { text: "Not metadata" },
          },
        };
      }
      if (method === "users.list") {
        return {
          members: [{ id: "U123", name: "alice" }],
          response_metadata: { next_cursor: "" },
        };
      }
      if (method === "search.messages") {
        return {
          messages: {
            matches: [{ channel: { id: "C1", name: "general" } }],
          },
        };
      }
      if (method === "conversations.mark") {
        return { ok: true };
      }
      return {
        channels: [{ id: "C1", name: "general" }],
        response_metadata: { next_cursor: "n1" },
      };
    },
  };

  const ctx: CliContext = {
    effectiveWorkspaceUrl: (flag?: string) => flag,
    assertWorkspaceSpecifiedForChannelNames: async () => {},
    withAutoRefresh: async <T>(input: {
      workspaceUrl: string | undefined;
      work: () => Promise<T>;
    }) => input.work(),
    getClientForWorkspace: async () => ({
      client: client as never,
      auth: { auth_type: "standard", token: "x" },
    }),
    normalizeUrl: (u: string) => u,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    parseContentType: () => "any",
    parseCurl: (_curl: string) => ({
      workspace_url: "https://workspace.slack.com",
      xoxc_token: "xoxc-1",
      xoxd_cookie: "xoxd-1",
    }),
    importDesktop: async () => ({
      cookie_d: "",
      teams: [],
      source: { leveldb_path: "", cookies_path: "" },
    }),
    importChrome: () => ({ cookie_d: "", teams: [] }),
    importBrave: async () => null,
    importFirefox: async () => null,
  };

  return { ctx, calls };
}

describe("channel info command", () => {
  const originalLog = console.log;
  const originalError = console.error;

  beforeEach(() => {
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = 0;
    console.log = originalLog;
    console.error = originalError;
  });

  test("looks up archived IDs directly and prints compact metadata with false flags", async () => {
    const { ctx, calls } = createContext();
    const getClient = mock(ctx.getClientForWorkspace);
    ctx.getClientForWorkspace = getClient;
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock((..._args: unknown[]) => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "info", "C01234567", "--workspace", "github.slack"], {
      from: "user",
    });

    expect(getClient).toHaveBeenCalledWith("github.slack");
    expect(calls).toEqual([{ method: "conversations.info", params: { channel: "C01234567" } }]);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      id: "C01234567",
      name: "general",
      is_archived: true,
      is_private: false,
      is_im: false,
      is_mpim: false,
      topic: "A topic",
    });
    expect(process.exitCode).toBe(0);
  });

  test.each(["#general", "general"])("resolves channel name %s", async (channel) => {
    const { ctx, calls } = createContext();
    const guard = mock(ctx.assertWorkspaceSpecifiedForChannelNames);
    ctx.assertWorkspaceSpecifiedForChannelNames = guard;
    const program = new Command();
    registerChannelCommand({ program, ctx });
    console.log = mock(() => {}) as typeof console.log;

    await program.parseAsync(["channel", "info", channel, "--workspace", "example.slack"], {
      from: "user",
    });

    expect(guard).toHaveBeenCalledWith({
      workspaceUrl: "example.slack",
      channels: [channel],
    });
    expect(calls.map((call) => call.method)).toEqual(["search.messages", "conversations.info"]);
    expect(calls[1]?.params.channel).toBe("C1");
    expect(process.exitCode).toBe(0);
  });

  test("keeps the DM user when the conversation has no name", async () => {
    const channel = {
      id: "D01234567",
      is_im: true,
      is_private: true,
      is_archived: false,
      user: "U01234567",
    };
    const { ctx, calls } = createContext({ channel });
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock((..._args: unknown[]) => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "info", channel.id], { from: "user" });

    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual(channel);
  });

  test.each(["channel_not_found", "not_in_channel", "missing_scope"])(
    "reports %s without printing successful JSON",
    async (error) => {
      const { ctx } = createContext({ error });
      const program = new Command();
      registerChannelCommand({ program, ctx });
      const log = mock(() => {});
      const err = mock(() => {});
      console.log = log as typeof console.log;
      console.error = err as typeof console.error;

      await program.parseAsync(["channel", "info", "C01234567"], { from: "user" });

      expect(log).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalledWith(error);
      expect(process.exitCode).toBe(1);
    },
  );

  test("rejects a response without a channel ID", async () => {
    const { ctx } = createContext({ channel: {} });
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "info", "C01234567"], { from: "user" });

    expect(err).toHaveBeenCalledWith("conversations.info returned no channel");
    expect(process.exitCode).toBe(1);
  });

  test("stops before lookup when the workspace guard rejects a name", async () => {
    const { ctx, calls } = createContext();
    ctx.assertWorkspaceSpecifiedForChannelNames = async () => {
      throw new Error("Specify --workspace for channel names");
    };
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "info", "#general"], { from: "user" });

    expect(calls).toHaveLength(0);
    expect(err).toHaveBeenCalledWith("Specify --workspace for channel names");
    expect(process.exitCode).toBe(1);
  });
});

describe("channel list command", () => {
  const originalLog = console.log;
  const originalError = console.error;

  beforeEach(() => {
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = 0;
    console.log = originalLog;
    console.error = originalError;
  });

  test("defaults to users.conversations for current user", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "list"], { from: "user" });

    expect(calls[0]?.method).toBe("users.conversations");
    expect(calls[0]?.params.limit).toBe(100);
    expect(calls[0]?.params.exclude_archived).toBe(true);
    expect(log).toHaveBeenCalled();
  });

  test("with --user id uses users.conversations and sets user directly", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "list", "--user", "U12345678"], { from: "user" });

    const convoCall = calls.find((c) => c.method === "users.conversations");
    expect(convoCall?.params.user).toBe("U12345678");
  });

  test("with --user handle resolves via users.list before users.conversations", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "list", "--user", "@alice"], { from: "user" });

    expect(calls.some((c) => c.method === "users.list")).toBe(true);
    const convoCall = calls.find((c) => c.method === "users.conversations");
    expect(convoCall?.params.user).toBe("U123");

    const usersListIndex = calls.findIndex((c) => c.method === "users.list");
    const convoIndex = calls.findIndex((c) => c.method === "users.conversations");
    expect(usersListIndex).toBeGreaterThanOrEqual(0);
    expect(convoIndex).toBeGreaterThanOrEqual(0);
    expect(usersListIndex).toBeLessThan(convoIndex);
  });

  test("with --user unknown handle is a hard error", async () => {
    const { ctx } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "list", "--user", "@unknown"], { from: "user" });

    expect(err).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("with --all uses conversations.list", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "list", "--all"], { from: "user" });

    expect(calls[0]?.method).toBe("conversations.list");
    expect(calls[0]?.params.exclude_archived).toBe(true);
  });

  test("forwards --limit and --cursor", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "list", "--limit", "50", "--cursor", "cursor-1"], {
      from: "user",
    });

    expect(calls[0]?.params.limit).toBe(50);
    expect(calls[0]?.params.cursor).toBe("cursor-1");
  });

  test("--all and --user is a hard error", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "list", "--all", "--user", "U123"], { from: "user" });

    expect(calls).toHaveLength(0);
    expect(err).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("invalid --limit is a hard error", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "list", "--limit", "abc"], { from: "user" });

    expect(calls).toHaveLength(0);
    expect(err).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  test("help text documents single-page pagination model", () => {
    const { ctx } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const channelCmd = program.commands.find((cmd) => cmd.name() === "channel");
    const listCmd = channelCmd?.commands.find((cmd) => cmd.name() === "list");

    const limitOpt = listCmd?.options.find((opt) => opt.long === "--limit");
    const cursorOpt = listCmd?.options.find((opt) => opt.long === "--cursor");

    expect(limitOpt?.description).toContain("one page");
    expect(cursorOpt?.description).toContain("next page");
  });
});

describe("channel mark command", () => {
  const originalLog = console.log;
  const originalError = console.error;

  beforeEach(() => {
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exitCode = 0;
    console.log = originalLog;
    console.error = originalError;
  });

  test("URL target extracts workspace from URL", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(
      ["channel", "mark", "https://workspace.slack.com/archives/C12345/p1234567890123456"],
      { from: "user" },
    );

    expect(calls.some((c) => c.method === "conversations.mark")).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  test("URL target rejects --workspace flag", async () => {
    const { ctx } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(
      [
        "channel",
        "mark",
        "https://workspace.slack.com/archives/C12345/p1234567890123456",
        "--workspace",
        "https://other.slack.com",
      ],
      { from: "user" },
    );

    expect(err).toHaveBeenCalled();
    expect(String((err as ReturnType<typeof mock>).mock.calls[0]?.[0])).toContain(
      "--workspace cannot be used with a URL target",
    );
    expect(process.exitCode).toBe(1);
  });

  test("channel target requires --ts", async () => {
    const { ctx } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const err = mock(() => {});
    console.error = err as typeof console.error;

    await program.parseAsync(["channel", "mark", "#general"], { from: "user" });

    expect(err).toHaveBeenCalled();
    expect(String((err as ReturnType<typeof mock>).mock.calls[0]?.[0])).toContain(
      "--ts is required",
    );
    expect(process.exitCode).toBe(1);
  });

  test("URL target allows --ts override", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(
      [
        "channel",
        "mark",
        "https://workspace.slack.com/archives/C12345/p1234567890123456",
        "--ts",
        "9999999999.999999",
      ],
      { from: "user" },
    );

    const markCall = calls.find((c) => c.method === "conversations.mark");
    expect(markCall).toBeDefined();
    expect(markCall?.params.ts).toBe("9999999999.999999");
    expect(process.exitCode).toBe(0);
  });

  test("channel target with --ts calls conversations.mark", async () => {
    const { ctx, calls } = createContext();
    const program = new Command();
    registerChannelCommand({ program, ctx });
    const log = mock(() => {});
    console.log = log as typeof console.log;

    await program.parseAsync(["channel", "mark", "#general", "--ts", "1234567890.123456"], {
      from: "user",
    });

    const markCall = calls.find((c) => c.method === "conversations.mark");
    expect(markCall).toBeDefined();
    expect(markCall?.params.ts).toBe("1234567890.123456");
    expect(process.exitCode).toBe(0);
  });
});
