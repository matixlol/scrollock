import ScrollockKit
import SwiftUI

/// Profiles pinned from search. Tapping one opens it in the in-app browser.
struct PinnedProfilesPanel: View {
  let pinned: PinnedProfiles
  let open: (URL) -> Void

  var body: some View {
    if !pinned.pins.isEmpty {
      Panel {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 72), spacing: 8, alignment: .top)], spacing: 18) {
          ForEach(pinned.pins) { pin in
            Button { open(pin.profile.url) } label: { PinTile(pin: pin) }
              .buttonStyle(.plain)
              .contextMenu {
                Button("Unpin", systemImage: "pin.slash") { withAnimation { pinned.toggle(pin.profile) } }
              }
              .task { await saveAvatar(of: pin) }
          }
        }
      }
    }
  }

  /// Keeps a copy of the picture. Tries again the next time the tile appears if it fails.
  private func saveAvatar(of pin: PinnedProfile) async {
    guard pin.avatar == nil, let url = pin.profile.avatarURL,
      let (data, response) = try? await URLSession.shared.data(from: url),
      (response as? HTTPURLResponse)?.statusCode == 200, UIImage(data: data) != nil
    else { return }
    pinned.setAvatar(data, for: pin.id)
  }
}

private struct PinTile: View {
  let pin: PinnedProfile

  var body: some View {
    let profile = pin.profile
    VStack(spacing: 8) {
      ProfileAvatar(profile: profile, saved: pin.avatar, size: 56)
      Text(profile.displayName.isEmpty ? profile.username : profile.displayName)
        .font(.caption.weight(.medium))
        .foregroundStyle(.primary)
        .lineLimit(1)
    }
    .frame(maxWidth: .infinity)
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("Open @\(profile.username) on \(profile.site.displayName)")
    .accessibilityIdentifier("pinnedProfile.\(profile.site.rawValue).\(profile.username)")
  }
}
