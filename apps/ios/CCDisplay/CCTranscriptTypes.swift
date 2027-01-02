import Foundation
import UIKit

// Display-layer types of the production Claude Code paper, separated from the
// production session model. The open-source app builds these from the
// computer's transcript entries (see CCBlockProjection.swift); nothing here
// talks to a server.

/// Image metadata of a transcript row. Bytes are fetched from the paired
/// computer's own server and opened with the session key (CCMediaLoader).
struct CCTranscriptMedia: Codable, Equatable {
    var sourceRole: String? = nil
    var mediaId: String?
    var url: String?
    var filename: String?
    var mimeType: String?
    var sizeBytes: Int?
    var width: Int?
    var height: Int?
    var expiresAt: String?
    var degraded: Bool?
    var encrypted: Bool? = nil
    var e2eSessionId: String? = nil
    var thumbUrl: String? = nil
    var thumbMediaId: String? = nil
    var thumbnailMediaId: String? = nil
    var thumbnailUrl: String? = nil
    var fullMediaId: String? = nil
    var fullUrl: String? = nil
    var state: String? = nil
    var reason: String? = nil
    /// Claude Code user_text only: attachments the bridge lifted out of the text.
    var attachments: [CCTranscriptMedia]? = nil
    var kind: String? = nil
    var attachmentsOnly: Bool? = nil

    var isImageAttachment: Bool {
        kind == "image" || (kind == nil && (mimeType ?? "").hasPrefix("image/"))
    }
}
