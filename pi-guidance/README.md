# pi-guidance

Owns provider-specific system prompt guidance through `before_agent_start`.

For the `anthropic` provider, it applies
[badlogic's subscription compatibility shim](https://gist.github.com/badlogic/69eb807f951fafcc35f8d864e091763e):
it replaces Pi's default identity with the Claude Agent SDK identity and removes
the generated Pi documentation section. This also applies to Anthropic API-key
sessions; other Claude providers are unaffected. Login and token refresh remain
Pi's responsibility. Use `/login anthropic` and choose Claude Pro/Max to sign in.
Anthropic controls subscription acceptance; the shim cannot guarantee it.

For other providers, it replaces Pi's built-in documentation block with
relevant documentation sections and examples, including local runtime and
source details in [runtime.md](runtime.md).

It preserves the surrounding prompt, including tool guidance, appended user
instructions, loaded context, and changes from earlier extensions. Custom
system prompts are left alone. If the built-in block is no longer recognized,
it skips the edit and reports one warning per extension instance.

The documentation matcher follows Pi's generated bullets, and the Anthropic
shim follows Pi 1.1's tagged prompt sections. Check them after Pi updates that
change the prompt. This uses the supported prompt hook; it does not modify Pi's
executable or installed documentation.

The extension is discovered automatically. Use `/reload` to load changes to
the extension and `APPEND_SYSTEM.md`.

Run checks from this directory:

```fish
npm test
npm run typecheck
```

The smoke tests use `/usr/bin/pi` with temporary configuration and a dummy
provider, and exit before inference. Development dependencies provide Pi API
types; the extension uses Pi's virtual modules at runtime.
