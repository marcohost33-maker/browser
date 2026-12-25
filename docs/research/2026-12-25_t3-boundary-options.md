# The boundary for T3 — options, criteria and what a reviewer has to look at

- Status: PREPARATION, no decision. The decision waits for an independent review (gate G5-T3).
- Date: 2026-12-25
- Relates to: WS-5 in [`MASTER_ROADMAP.md`](../MASTER_ROADMAP.md), ADR-005, ADR-006, D6 in
  [`OPEN_DECISIONS.md`](../OPEN_DECISIONS.md),
  [`spike/outer-sandbox`](../../spike/outer-sandbox/README.md)
- Method: statements are measured here, read in the primary source, or marked as *reported*
  (seen only in search results) or *not checked*

T3 is arbitrary foreign content. Somebody who can take over the browser is part of the
assumption. The question is what then stands between them and the host.

## Options

| | Box (measured) | gVisor | Virtual machine |
|---|---|---|---|
| Between browser and host kernel | a filter in front of the same kernel | a kernel of its own in user space | a kernel of its own behind the processor's virtualization |
| One flaw in Linux ends it | **yes**, if the browser can reach it | only in the few calls the sandbox itself makes | no, but one in KVM or in the monitor does |
| No network means | an empty namespace, checked from outside | its own network stack, switched off | no network device |
| Window | needs the display socket of the host | *reported*: GNOME with Chrome runs in it | crosvm forwards Wayland; Firecracker has no display |
| What has to be patched | browser, bubblewrap, host | also gVisor | also a guest kernel, a guest system and the monitor |
| Needs | user namespaces, systemd | Linux 5.9 or later | `/dev/kvm`, so no nested machine without support for it |
| Start | +0.12 s for a browser | *not checked* | Firecracker: up to 125 ms until the guest starts its first program, without a window and with a minimal kernel |
| Outside Linux | nothing to carry over | nothing to carry over | the same guest can run elsewhere; the monitor differs |

Facts behind it:

- **The shared kernel is the known weak place.** CVE-2026-23111, a flaw in `nf_tables`,
  gives root on the host and needs what a user namespace grants (*reported*). This one is
  out of reach in the box, because the filter allows only the routing part of netlink. The
  next one may not be: the browser needs user namespaces, so they stay available.
- **The filter does pay.** Of the kernel exploits Google received for its programme in the
  year before June 2023, 60 % used io_uring (*reported*). The box refuses it.
- **Virtual machine monitors avoid that class on purpose.** Cloud Hypervisor states that it
  uses no user namespaces and no AF_ALG, so flaws there are of no use to a guest. It also
  states what it trusts: processor, firmware and the host kernel.
- **ChromeOS made the same choice** for foreign Linux programs: the virtual machine is the
  security boundary, the container in it is not (*reported*). crosvm is its monitor. It puts
  each device in a process of its own with few rights.
- **A window costs in every variant.** In the box the program speaks to the display server
  directly. With crosvm it goes through the virtual graphics device and a proxy
  (`sommelier`), which has to be built from source.

## Criteria for the decision

A veto counts, however good the rest is.

| Criterion | Veto if | Box today |
|---|---|---|
| 1. Boundary | a single known class of flaws in the host kernel, reachable from the browser, is enough | **not met** |
| 2. No egress | one of the 44 channels, a name lookup or a socket of a program gets out | channels: met; program: argued, not measured |
| 3. Seen from outside | the state cannot be confirmed before the first foreign byte | met |
| 4. Browser sandbox | it has to be switched off | met |
| 5. Window and input | the path gives more than the window's own content and input | open in every variant |
| 6. Patches | nobody is named who ships guest kernel, monitor and browser within the agreed time | open (staffing) |
| 7. Availability | the target machines lack what it needs, and there is no refusal in its place | open |
| 8. Other systems | there is no way for Windows and macOS | **not met** |
| 9. Cost | start and memory for each package exceed the budget, which has to be set first | start: +0.12 s; memory: not measured |

## Recommendation

1. **Plan T3 with a virtual machine as the boundary and keep the box around its monitor.**
   Criteria 1 and 8 cannot be met by improving the box. The box is not lost: a monitor is a
   program that needs little, which is what the box is good at, and the check from outside,
   the limits and the package hand-over stay as they are.
2. **Do not hold T1 and T2 up for it.** Their content is signed and reviewed.
3. **Measure before deciding.** Next experiment: crosvm without a network device, on a
   machine with `/dev/kvm`, with the 44 channels and the harness of ADR-006 unchanged. It
   ends the idea if a window is not possible without a second open path, or if start and
   memory miss a budget that is set before the run. gVisor is the fallback for machines without virtualization; to be
   checked first is whether the browser keeps its own sandbox there.

What speaks against it: a guest system is one more thing to patch, on the same day as the
browser. Without a name for criterion 6 a virtual machine that is out of date is the
weaker choice.

## For the independent review

A second instance of the model that wrote the box has reviewed it without knowing the
reasons behind it. It found eight defects, listed in the README of the spike. It shares the
blind spots of the author and is **not** the review that the gate asks for.

What it did not look at, and what the reviewer should start with:

- a hostile program in the box: exhaustion outside the listed limits, kernel resources
  counted per account, what can be done to the first process of the box
- what the shared `/usr` and `/proc` tell the program
- the supervisor under an ordinary account, and the control-group limits
- the path for windows, input, sound and graphics, which does not exist yet
- the statement about CVE-2026-87766 and the other sources

The reviewer needs: a named commit, `npm test -- tests/outer-sandbox tests/e2e` on Ubuntu
24.04 after `spike/outer-sandbox/prepare-ubuntu.sh`, the README with its limits, and the
right to publish the result whatever it says.

## Sources

- [Firecracker, specification](https://github.com/firecracker-microvm/firecracker/blob/main/SPECIFICATION.md)
  and [design](https://github.com/firecracker-microvm/firecracker/blob/main/docs/design.md)
- [crosvm, sandboxing](https://github.com/google/crosvm/blob/main/docs/book/src/appendix/sandboxing.md)
  and [Wayland](https://github.com/google/crosvm/blob/main/docs/book/src/devices/wayland.md)
- [Cloud Hypervisor, threat model](https://github.com/cloud-hypervisor/cloud-hypervisor/blob/main/docs/threat-model.md)
- [gVisor, security model](https://github.com/google/gvisor/blob/master/g3doc/architecture_guide/security.md)
  and [platforms](https://github.com/google/gvisor/blob/master/g3doc/architecture_guide/platforms.md)
- *Reported*, from search results only: [gVisor with a desktop](https://gvisor.dev/blog/2026/09/17/systemd-in-gvisor/),
  [CVE-2026-23111](https://osv.dev/vulnerability/CVE-2026-23111),
  [Google on kernel exploits, June 2023](https://security.googleblog.com/2023/06/learnings-from-kctf-vrps-42-linux.html),
  [ChromeOS, containers and virtual machines](https://chromium.googlesource.com/chromiumos/docs/+/HEAD/containers_and_vms.md)
