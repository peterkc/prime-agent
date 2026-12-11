"""Prime Agent session-to-session messaging skill.

All routing and sender identity live in the TypeScript daemon. These functions
only call the host bridge exposed inside the Prime Agent kernel.
"""

from __future__ import annotations

from typing import Any, Literal

from rlm import host_request

ReceiverRole = Literal["parent", "sibling", "child"]
_MESSAGE_DISPLAY_MIME = "application/vnd.prime-agent.agent-message+json"


async def list_mesh_peers() -> list[dict[str, str]]:
    """List enrolled Cotal peer addresses, excluding this session."""
    result = await host_request("agent_message.list_mesh_peers", {})
    return result["peers"]


async def send(
    message: str,
    broadcast_message: str | None = None,
    *,
    receiver_role: ReceiverRole | str | None = None,
    receiver_name: str | None = None,
    can_wait: bool | None = None,
    reply_to: str | None = None,
) -> dict[str, Any]:
    """Send by family role, local-space name or ID, or broadcast."""
    if can_wait is not None and not isinstance(can_wait, bool):
        raise TypeError("can_wait must be bool or None")
    if reply_to is not None and (not isinstance(reply_to, str) or not reply_to.strip()):
        raise TypeError("reply_to must be a nonempty message ID or None")
    roles = ("parent", "sibling", "child")
    if broadcast_message is not None:
        if message != "all":
            raise TypeError(
                "positional agent_message.send targets are not supported; use receiver_role and receiver_name"
            )
        if receiver_role is not None or receiver_name is not None:
            raise TypeError("broadcast cannot be combined with receiver_role/receiver_name")
        payload: dict[str, Any] = {
            "target": "all",
            "message": broadcast_message,
        }
    else:
        if receiver_role is not None and receiver_role not in roles:
            raise ValueError('receiver_role must be "parent", "sibling", or "child"')
        if not isinstance(message, str):
            raise TypeError(f"message must be str, got {type(message).__name__}")
        if receiver_role == "parent":
            if receiver_name is not None:
                raise ValueError("receiver_name must be omitted for parent messages")
        elif not isinstance(receiver_name, str) or not receiver_name.strip():
            if receiver_role is None:
                raise ValueError("receiver_name is required when receiver_role is omitted")
            raise ValueError("receiver_name is required for sibling and child messages")
        payload: dict[str, Any] = {"message": message, "receiver_name": receiver_name}
        if receiver_role is not None:
            payload["receiver_role"] = receiver_role
    if can_wait is not None:
        payload["can_wait"] = can_wait
    if reply_to is not None:
        payload["reply_to"] = reply_to
    receipt = await host_request("agent_message.send", payload)
    receipts = receipt.get("receipts") if isinstance(receipt, dict) else None
    if isinstance(receipts, list):
        for item in receipts:
            if isinstance(item, dict) and "deliveryStatus" in item:
                _emit_sent_message(item)
    else:
        _emit_sent_message(receipt, receiver_role)
    return receipt


def _emit_sent_message(receipt: dict[str, Any], receiver_role: str | None = None) -> None:
    try:
        from rlm import emit

        label = "Agent message queued" if receipt.get("deliveryStatus") == "queued" else "Agent message sent"
        display_receipt = dict(receipt)
        if receiver_role in ("parent", "sibling", "child"):
            display_receipt["receiverRole"] = receiver_role
        emit(
            {
                _MESSAGE_DISPLAY_MIME: display_receipt,
                "text/plain": label,
            }
        )
    except Exception:
        pass
