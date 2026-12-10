// peer-transport.ts
//
// Adapter between the durable outbox and the native peer service.
//
// The outbox must not import the Pi SDK, and the peer service is SDK-free,
// so this module only translates `PeerOutboundRow` into a `service.send()`
// call and maps the outcome (or a thrown DeliveryError) back into the
// `PeerSendResult` the outbox classifies. index.ts owns the PeerService
// instance and hands a getter here so the outbox survives service restarts.

import { DeliveryError } from "./protocol.ts";
import type { PeerOutboundRow, PeerSendResult, PeerTransport } from "./peer-outbox.ts";
import type { PeerService } from "./service.ts";

/** The receiver's latched refusal (service.deliver -> "dropped_cancelled")
 * reaches the sender as a DeliveryError whose code is not in the retryable
 * or uncertain sets. The outbox keeps such a row only when the error text
 * carries the latched marker, so translate the code into the same shape the
 * upstream transport produced. */
const LATCHED_MESSAGE =
	"stopped: Observed cancellation; receiver must run peer action=resume (dropped messages never replay)";

export function createNativePeerTransport(service: () => Pick<PeerService, "send">): PeerTransport {
	return {
		async send(row: PeerOutboundRow): Promise<PeerSendResult> {
			try {
				const receipt = await service().send({
					target: row.target,
					text: row.message,
					summary: row.summary,
					messageId: row.messageId,
				});
				return {
					status: receipt.status,
					messageId: receipt.messageId,
					retryable: receipt.retryable,
					resolvedInstanceId: receipt.target?.instanceId,
					resolvedPeerId: receipt.target?.id,
				};
			} catch (error) {
				if (error instanceof DeliveryError) {
					return {
						status: error.code,
						error: error.code === "dropped_cancelled" ? LATCHED_MESSAGE : error.message,
						retryable: error.retryable,
					};
				}
				return {
					status: "transport_error",
					error: error instanceof Error ? error.message : String(error),
					retryable: true,
				};
			}
		},
	};
}
