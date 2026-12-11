import Foundation
import os.signpost

/// Points-of-interest signposts around paper work, visible in Instruments.
/// Only fixed operation names leave this boundary; nothing is collected or sent.
enum ContentPerformance {
    enum Operation: String {
        case markdown, ccLayout, ccApply, codexApply
    }
    struct Token {
        fileprivate let signpost: OSSignpostID
    }
    private static let log = OSLog(subsystem: "org.agentcontrol.performance", category: .pointsOfInterest)

    static func begin(_ operation: Operation, size: Int? = nil) -> Token {
        let id = log.signpostsEnabled ? OSSignpostID(log: log) : .invalid
        if id != .invalid {
            os_signpost(.begin, log: log, name: "ContentWork", signpostID: id,
                        "%{public}@", operation.rawValue as NSString)
        }
        return Token(signpost: id)
    }

    static func end(_ token: Token) {
        if token.signpost != .invalid {
            os_signpost(.end, log: log, name: "ContentWork", signpostID: token.signpost)
        }
    }
}
