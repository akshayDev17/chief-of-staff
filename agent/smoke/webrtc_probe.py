"""The smoke test's WebRTC check: the image's real Chrome, launched with a
session as the product launches it (cos_agent.browser.launch with a Proxy),
sends no WebRTC UDP of its own.

Runs inside the image itself, on the smoke test's network with no internet.
It listens for UDP on this container's own address and gives Chrome that
address as a STUN server: a Chrome that may send UDP outside its proxy sends
STUN binding requests there. The listener first hears a datagram this script
sends, so its silence afterwards means Chrome sent none.

Exits non-zero when Chrome sends a datagram or gathers a candidate. Usage:
  python webrtc_probe.py
"""

import asyncio
import socket
import sys

from cos_agent.browser import BrowserSettings, Proxy, launch

STUN_PORT = 3478
MARKER = b"the listener hears UDP"

# Gathers ICE candidates with the one STUN server, for as long as Chrome
# takes (a Chrome that sends no UDP is done at once).
GATHER = """async (stun) => {
  const peer = new RTCPeerConnection({ iceServers: [{ urls: stun }] });
  peer.createDataChannel("probe");
  const candidates = [];
  peer.onicecandidate = (event) => { if (event.candidate) candidates.push(event.candidate.candidate); };
  await peer.setLocalDescription(await peer.createOffer());
  await new Promise((done) => {
    peer.onicegatheringstatechange = () => peer.iceGatheringState === "complete" && done();
    setTimeout(done, 5000);
  });
  return candidates;
}"""


class Listener(asyncio.DatagramProtocol):
    def __init__(self) -> None:
        self.got: list[bytes] = []

    def datagram_received(self, data: bytes, addr) -> None:
        self.got.append(data)


def expect(condition: bool, what: str, seen) -> None:
    if not condition:
        sys.exit(f"FAIL: {what}\n  saw: {seen!r}")
    print(f"ok: {what}")


async def main() -> None:
    own = socket.gethostbyname(socket.gethostname())
    transport, listener = await asyncio.get_running_loop().create_datagram_endpoint(Listener, local_addr=("0.0.0.0", STUN_PORT))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sender:
        sender.sendto(MARKER, (own, STUN_PORT))
    await asyncio.sleep(0.5)
    expect(listener.got == [MARKER], "the listener hears UDP sent to this container's address", listener.got)

    # A made-up session: no page is loaded, so its gateway is never asked.
    session = Proxy(server="http://gateway.invalid:8080", username="smoke-session", password="made-up")
    started = await launch(BrowserSettings(locale="en-IN", time_zone="Asia/Kolkata"), None, session)
    try:
        page = await started.context.new_page()
        candidates = await page.evaluate(GATHER, f"stun:{own}:{STUN_PORT}")
        # Time for a datagram already sent to arrive.
        await asyncio.sleep(1)
    finally:
        await started.context.close()
        await started.browser.close()
        await started.playwright.stop()
    transport.close()

    sent = listener.got[1:]
    expect(not sent, "Chrome with a session sends no WebRTC UDP of its own", [f"{len(d)} bytes, STUN binding request: {d[:2] == bytes([0, 1])}" for d in sent])
    expect(not candidates, "Chrome with a session gathers no WebRTC candidate outside the proxy", candidates)


if __name__ == "__main__":
    asyncio.run(main())
