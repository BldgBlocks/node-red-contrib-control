# @bldgblocks/node-red-contrib-control
Sedona-inspired control nodes for stateful logic.

This is a rather large node collection. Contributions are appreciated.

*** If you are reading this, the package was posted very recently and changes will be flowing as I get examples updated. ***

## Intro
This is intended for HVAC usage but the logic applies to anything. 

Industry visual scripting tools, with Sedona being the original open source solution, use a stateful multi-in/out architecture. Any paradigm can be used in NodeRED but you need to standardize on how things are done. 

Logic should be general, combinable, reusable and easily updated. NodeRED is like a blank canvas and I see this project as a way to provide some standardization with the logic. Seemingly simple, foundational, logic functions standardized. It helps me wrap my head around how to get things done and follow flows when I can wire things in branches that store an outcome and the ability to track which inputs are doing what...

There are TONS of fantastic node libraries out there but usually focusing on one area, or even one node. For my purposes, I want a core set of nodes all in one library that work in a certain, stateful way.

- Full status display of many states
- Full help sections
- Stateful node operation
- Multiple inputs through data tagging
- Many node types. Math, logic, test functions (sqaure wave, sine wave, tick tock, ...), specialized
- Most nodes utilize the Typed Input type to assign global variables
- Validation. Runtime validation is relied on in most cases to evaluate Typed Inputs and provides a status message to indicate errors encountered.
- Node commands, such as 'reset' or 'mode' or changing setpoints via messages.

## How To Use
<img width="1049" height="131" alt="Screenshot_20251204_194633" src="https://github.com/user-attachments/assets/d29fb46d-c23d-4185-a9e7-f01ff1efdb81" />

The help section of every node describes the expected msg.context (data tag) for the intended msg.payload incoming. You can of course do this as you process data through a 'change' block, or use the provided 'contextual label' block which makes it easier to add and remove tags, more compact (especially if label hidden), and more transparent of the data flowing (ALL nodes contain complete status usage). Most nodes use a simple in1, in2, and so on. 

##### Example
An 'and' block set to 4 slots must recieve `true` values on each inX at some point to evaluate to a `true` output. Where as, an 'or' block set to 4 inputs could have any input trigger a `true` evaluation. However, a remaining `true` would prevent evaluating to `false`. So the flow may look like 4 small tagging nodes configured in1,in2,in3,in4 connecting to the 'and' block and just wiring your branches of logic to those inputs. You can also negate or have multiple connected to an input and you can watch as each comes in to evaluate. Just try to keep it clean.

## Alarm Control Center
> **Moved:** the Alarm Control Center (alarm-collector, alarm-service, alarm-config) and the history nodes (history-collector, history-config, history-buffer, history-service) now live in [@bldgblocks/node-red-contrib-hvac](https://github.com/BldgBlocks/node-red-contrib-hvac). Node type names are unchanged, so existing flows keep working after installing that package. The documentation below is retained for reference.

A complete alarm system for buildings, built from four cooperating nodes plus a Dashboard 2.0 widget:

- **alarm-collector** — watches a point (or any condition) and publishes alarm events on the `bldgblocks:alarms:state-change` bus with topic, priority (urgent/high/normal/low), title, message, and value.
- **alarm-service** — stateless relay and delivery engine. Tracks active alarms, enriches events with ack/silence/escalation state, runs the escalation ladder and an anti-spam gate (rate limiting with coalescing, storm detection), and delivers notifications via [apprise](https://github.com/caronc/apprise) or emits plans for your own flow.
- **alarm-config** — the master registry. Owns and persists the roster (people + tiers), notification rules, and escalation policy to `~/.bldgblocks/alarms/`.
- **alarm-center** (Dashboard 2.0 widget) — the operator's view: acknowledge and silence alarms, tune notification rules, and manage the people roster from the dashboard.

### The widget
![Alarm Control Center — alarms, notification rules, and roster panels](docs/images/alarm-center-v3.gif)

The three panels, cycling:

1. **Alarms** — active alarms sorted by priority, with one-click acknowledge and silence. Recently cleared alarms stay visible (dimmed) for an hour.
2. **Notification Rules** — rules written as sentences: *"When alarm [mentions a keyword] is at least [priority] → [what happens]"*. Action chips add overrides — escalate an extra tier immediately, bypass quiet hours, or use a custom escalation ladder.
3. **People & Escalation** — the roster assigns people to tiers (1 = first responder, 2 = backup, 3 = management). Unacknowledged alarms re-notify higher tiers on the escalation ladder until someone acknowledges.

### Delivery with apprise
Notifications are delivered through [apprise](https://github.com/caronc/apprise), which runs locally on the same machine as Node-RED and handles every transport. Each person's targets are full apprise URLs — for ntfy:

```
ntfy://localhost/topic   # local ntfy server
ntfy://host/topic        # remote ntfy server
ntfy://topic             # public ntfy.sh
```

apprise supports 100+ services (Telegram, Pushover, email, Slack, Gotify, ...) — whatever URL you type is passed straight to the apprise CLI. Prefer wiring your own delivery? Set the alarm-service to **Direct** mode and it emits notification plans on its second output instead.

## Install
##### Via NodeRED Palette Manager

Search for the package name and add to your project.

##### Via NPM
```
# Navigate to Node-RED user directory (varies by installation)
- $ cd ~/.node-red
- $ npm install @bldgblocks/node-red-contrib-control
# then restart node-red
```

## Testing
Tests use [Mocha](https://mochajs.org/) and [node-red-node-test-helper](https://github.com/node-red/node-red-node-test-helper) to run nodes in an isolated, in-memory Node-RED runtime. Your live Node-RED instance is never touched.

```bash
npm install   # install dev dependencies (mocha, test helper)
npm test      # run all tests
```

Test files live in `test/` and follow the naming convention `*_spec.js`. Shared utilities are in `test/test-helpers.js`.
