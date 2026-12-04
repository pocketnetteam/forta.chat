/// The foreground and background are eligible to route a placed call. The
/// inactive state also covers system overlays that can take audio focus.
enum OutgoingAudioActivation {
    static func permits(placed: Bool, playoutConfirmed: Bool, foreground: Bool, background: Bool) -> Bool {
        // Activating while the call is still ringing leaves the host active
        // on return. WebKit's first remote sound then interrupts that session.
        placed && playoutConfirmed && (foreground || background)
    }
}

/// One interruption can follow a new WK camera on a route with established playout.
/// JS also requires the SDK to have adopted that fresh camera in the user's command.
final class OutgoingCameraHandoff {
    private var cameraStarted: Double?
    private var pending: (receipt: Int, at: Double)?
    private var sequence = 0
    private(set) var observesLoss = false

    func changed(fromNone: Bool, active: Bool, at: Double) {
        if !active { pending = nil }
        cameraStarted = active && fromNone ? at : nil
    }

    func began(at: Double, eligible: Bool) -> Int? {
        pending = nil
        let start = cameraStarted
        cameraStarted = nil
        guard eligible, let start, at >= start, at - start <= 1 else { return nil }
        sequence += 1
        pending = (sequence, at)
        return sequence
    }

    func confirm(receipt: Int, at: Double, healthy: Bool) -> Bool {
        guard let entry = pending, entry.receipt == receipt else { return false }
        pending = nil
        guard healthy, at >= entry.at, at - entry.at <= 1 else { return false }
        // WebKit can leave the host session interrupted throughout the call.
        // Another system call may only be visible to CXCallObserver and WebKit.
        observesLoss = true
        return true
    }
}
