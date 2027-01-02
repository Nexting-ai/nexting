import SwiftUI
import UIKit

struct CursorArtifact: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var mimeType: String?
    var imageData: Data?
}

/// The working tree's changes, as the production review sheet shows them.
struct CursorReview: Equatable, Sendable {
    var summary: String
    var files: [String]
    var additions: Int
    var deletions: Int
    var diff: String = ""
    /// The computer could not read the changes; `summary` says why.
    var unavailable: Bool = false
}

private extension Font {
    /// Production `Font.paper`: system type at the paper's text scale.
    static func cursorPaper(_ size: CGFloat, weight: Font.Weight = .regular, design: Font.Design = .default) -> Font {
        .system(size: ChatPaperTypography.pointSize(size), weight: weight, design: design)
    }
}

/// The last item of the production Cursor paper: the agent's plan list,
/// its background tasks and generated images. Requests (permission,
/// question, plan approval) are answered from the app's approval cards, not
/// here; nothing in this footer changes anything on the computer.
struct CursorPaperFooter: View {
    let todos: [CursorTodo]
    let tasks: [CursorTask]
    let artifacts: [CursorArtifact]

    var isEmpty: Bool { todos.isEmpty && tasks.isEmpty && artifacts.isEmpty }

    /// Repaints the footer cell only when what it shows changed.
    var token: String {
        [
            "t\(todos.map { "\($0.id):\($0.completed)" }.joined())",
            "k\(tasks.map { "\($0.id):\($0.status)" }.joined())",
            "a\(artifacts.map(\.id).joined())",
        ].joined(separator: "|")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !todos.isEmpty { todoPanel }
            if !tasks.isEmpty { taskPanel }
            ForEach(artifacts) { CursorArtifactView(artifact: $0) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var todoPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(L10n.Cursor.footerPlan, systemImage: "checklist")
                .font(.cursorPaper(14, weight: .medium))
            ForEach(todos) { todo in
                Label(todo.text, systemImage: todo.completed ? "checkmark.circle.fill" : "circle")
                    .font(.cursorPaper(13))
                    .foregroundColor(todo.completed ? NextingTheme.textTertiary : NextingTheme.textPrimary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NextingTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var taskPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(tasks) { task in
                HStack {
                    ProgressView().controlSize(.small)
                    VStack(alignment: .leading) {
                        Text(task.title).font(.cursorPaper(13))
                        if let detail = task.detail { Text(detail).font(.cursorPaper(11)) }
                    }
                    Spacer()
                    Text(task.status).font(.cursorPaper(10, design: .monospaced))
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NextingTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }
}

/// Production `CursorArtifactView` without annotation or file open: the
/// generated image is shown from the bytes the computer sent.
struct CursorArtifactView: View {
    let artifact: CursorArtifact

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Image(systemName: "sparkles.rectangle.stack")
                    .foregroundColor(NextingTheme.accent)
                Text(artifact.title)
                    .font(.cursorPaper(15, weight: .medium))
                Spacer()
            }
            if let data = artifact.imageData, let image = UIImage(data: data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else {
                Label(artifact.mimeType ?? L10n.Cursor.generatedArtifact, systemImage: "doc.richtext")
                    .foregroundColor(NextingTheme.textSecondary)
            }
        }
        .padding(14)
        .background(NextingTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// Production `CursorReviewView`, read-only: summary, line counts, files and
/// the diff. Refresh reads the working tree again through the computer.
/// There is no merge: the phone never changes the repository from here.
struct CursorReviewView: View {
    let review: CursorReview?
    var onRefresh: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(L10n.Cursor.review)
                    .font(NextingTheme.headlineFont(22))
                Text(review?.summary ?? L10n.Cursor.reviewLoading)
                    .font(NextingTheme.bodyFont(15))
                if let review, !review.unavailable {
                    HStack(spacing: 14) {
                        Label("+\(review.additions)", systemImage: "plus").foregroundColor(.green)
                        Label("−\(review.deletions)", systemImage: "minus").foregroundColor(.red)
                    }
                    ForEach(review.files, id: \.self) { file in
                        Label(file, systemImage: "doc.text")
                            .font(NextingTheme.monoFont(13))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(NextingTheme.surface)
                            .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                    if !review.diff.isEmpty {
                        ScrollView(.horizontal) {
                            Text(review.diff)
                                .font(NextingTheme.monoFont(11))
                                .textSelection(.enabled)
                        }
                        .padding(12)
                        .background(NextingTheme.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }
                }
                Button(action: onRefresh) {
                    Label(L10n.Cursor.reviewRefresh, systemImage: "arrow.clockwise")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
            }
            .padding()
        }
        .background(NextingTheme.background)
    }
}
