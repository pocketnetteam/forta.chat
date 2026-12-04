// Run with swiftc together with ios/App/App/OutgoingAudioActivation.swift.
import Foundation

@main
enum OutgoingAudioActivationTests {
    private enum AppState { case foreground, inactive, background }

    private static func check(_ state: AppState, _ playout: Bool, _ expected: Bool, placed: Bool = true) throws {
        let activated = OutgoingAudioActivation.permits(
            placed: placed, playoutConfirmed: playout,
            foreground: state == .foreground, background: state == .background
        )
        if activated != expected {
            throw NSError(domain: "OutgoingAudioActivationTests", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "\(state), placed=\(placed), playout=\(playout): expected activation=\(expected)",
            ])
        }
    }

    static func main() throws {
        // Ringing: background the app and restore it before the peer answers.
        for state in [AppState.foreground, .inactive, .background, .inactive, .foreground] {
            try check(state, false, false)
        }
        try check(.foreground, true, true)

        // The peer answers while we are still backgrounded. Actual playback
        // advances there, or on resume if WebKit suspended the document.
        try check(.background, false, false)
        try check(.background, true, true)
        try check(.inactive, true, false)
        try check(.foreground, true, true)
        try check(.background, true, false, placed: false)

        // Multiple quick state changes cannot replace a missing playback signal.
        for state in [AppState.background, .inactive, .foreground, .inactive, .background] {
            try check(state, false, false)
        }
        let camera = OutgoingCameraHandoff()
        camera.changed(fromNone: true, active: true, at: 4)
        precondition(camera.began(at: 4.5, eligible: true) == 1)
        precondition(camera.confirm(receipt: 1, at: 4.6, healthy: true))
        precondition(camera.observesLoss)
        precondition(camera.began(at: 4.7, eligible: true) == nil)
        camera.changed(fromNone: false, active: true, at: 5)
        precondition(camera.began(at: 5.2, eligible: true) == nil)
        camera.changed(fromNone: true, active: true, at: 6)
        precondition(camera.began(at: 7.1, eligible: true) == nil)
        camera.changed(fromNone: true, active: true, at: 8)
        let pending = camera.began(at: 8.3, eligible: true)!
        precondition(camera.began(at: 8.31, eligible: true) == nil)
        precondition(!camera.confirm(receipt: pending, at: 8.4, healthy: true))
        camera.changed(fromNone: true, active: true, at: 9)
        precondition(camera.began(at: 9.2, eligible: false) == nil)
        let next = OutgoingCameraHandoff()
        precondition(!next.observesLoss)
        next.changed(fromNone: true, active: true, at: 11)
        let unrelated = next.began(at: 11.4, eligible: true)!
        precondition(!next.confirm(receipt: unrelated + 1, at: 11.5, healthy: true))
        precondition(!next.confirm(receipt: unrelated, at: 11.5, healthy: false))
        precondition(!next.confirm(receipt: unrelated, at: 11.6, healthy: true))
        next.changed(fromNone: true, active: true, at: 12)
        let abandoned = next.began(at: 12.2, eligible: true)!
        next.changed(fromNone: false, active: false, at: 12.3)
        precondition(!next.confirm(receipt: abandoned, at: 12.4, healthy: true))
        precondition(!next.observesLoss)
        print("Outgoing audio activation and camera handoff passed")
    }
}
