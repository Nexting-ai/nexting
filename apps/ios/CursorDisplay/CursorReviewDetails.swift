import SwiftUI
import UIKit

/// Display only the diff. The host owns refresh and any actions on the review.
struct CursorReviewDetails: View {
    let additions: Int
    let deletions: Int
    let files: [String]
    let diff: String
    let icon: (String) -> Image

    var body: some View {
        HStack(spacing: 14) {
            Label { Text("+\(additions)") } icon: { icon("plus") }
                .foregroundColor(.green)
            Label { Text("−\(deletions)") } icon: { icon("minus") }
                .foregroundColor(.red)
        }
        ForEach(files, id: \.self) { file in
            Label { Text(file) } icon: { icon("doc.text") }
                .font(NextingTheme.monoFont(13))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(NextingTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: 12))
        }
        if !diff.isEmpty {
            ScrollView(.horizontal) {
                Text(diff)
                    .font(NextingTheme.monoFont(11))
                    .textSelection(.enabled)
            }
            .padding(12)
            .background(NextingTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 12))
        }
    }
}

struct CursorArtifactPreview<Placeholder: View>: View {
    let imageData: Data?
    let placeholder: () -> Placeholder

    var body: some View {
        if let imageData, let image = UIImage(data: imageData) {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        } else {
            placeholder().foregroundColor(NextingTheme.textSecondary)
        }
    }
}
