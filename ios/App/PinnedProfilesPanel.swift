import ScrollockKit
import SwiftUI

/// Profiles pinned from search. Tapping one opens it in the in-app browser.
/// Holding one picks it up: moving it reorders the pins, and letting go
/// without moving offers to unpin it.
///
/// One gesture does both because a context menu takes over a drag that
/// crosses it, so dragging a pin down a row could unpin it.
struct PinnedProfilesPanel: View {
  let pinned: PinnedProfiles
  let open: (URL) -> Void
  @State private var lifted: Lifted?
  @State private var unpinning: PinnedProfile.ID?
  @State private var frames: [PinnedProfile.ID: CGRect] = [:]

  private struct Lifted {
    var pin: PinnedProfile
    /// Every pin's place when the drag began. Reordering doesn't change them.
    var slots: [CGRect]
    var origin: CGRect
    var touch: CGPoint
    var translation = CGSize.zero
    var moved = false
    var held = true

    var center: CGPoint { CGPoint(x: origin.midX + translation.width, y: origin.midY + translation.height) }
  }

  var body: some View {
    if !pinned.pins.isEmpty {
      Panel {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 72), spacing: 8, alignment: .top)], spacing: 18) {
          ForEach(pinned.pins) { pin in
            Button {
              // Letting go after a hold also counts as a tap.
              if lifted == nil { open(pin.profile.url) }
            } label: {
              PinTile(pin: pin).opacity(lifted?.pin.id == pin.id ? 0 : 1)
            }
            .buttonStyle(.plain)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("pins")) } action: { frames[pin.id] = $0 }
            .confirmationDialog(
              "@\(pin.profile.username) on \(pin.profile.site.displayName)",
              isPresented: Binding(get: { unpinning == pin.id }, set: { if !$0 { unpinning = nil } }),
              titleVisibility: .visible
            ) {
              Button("Unpin", role: .destructive) { unpin(pin) }
            }
            .accessibilityAction(named: "Unpin") { unpin(pin) }
            .task { await saveAvatar(of: pin) }
          }
        }
        .background(HoldGesture(onChange: hold))
        .overlay {
          if let lifted {
            PinTile(pin: lifted.pin)
              .frame(width: lifted.origin.width)
              .scaleEffect(lifted.held ? 1.12 : 1)
              .shadow(color: .black.opacity(lifted.held ? 0.2 : 0), radius: 8, y: 4)
              .position(lifted.center)
              .allowsHitTesting(false)
              .accessibilityHidden(true)
          }
        }
        .coordinateSpace(.named("pins"))
      }
      // Above the other panels, so a pin dragged past the edge stays visible.
      .zIndex(1)
      .sensoryFeedback(.impact, trigger: lifted?.pin.id) { _, id in id != nil }
    }
  }

  private func hold(_ state: UIGestureRecognizer.State, at point: CGPoint) {
    switch state {
    case .began:
      guard lifted == nil, let pin = pinned.pins.first(where: { frames[$0.id]?.contains(point) == true }),
        let origin = frames[pin.id]
      else { return }
      lifted = Lifted(pin: pin, slots: pinned.pins.compactMap { frames[$0.id] }, origin: origin, touch: point)
    case .changed:
      follow(point)
    case .ended:
      if let lifted, !lifted.moved { unpinning = lifted.pin.id }
      putDown()
    default:
      putDown()
    }
  }

  private func follow(_ point: CGPoint) {
    guard var lifted else { return }
    let translation = CGSize(width: point.x - lifted.touch.x, height: point.y - lifted.touch.y)
    guard lifted.moved || hypot(translation.width, translation.height) > 8 else { return }
    lifted.moved = true
    lifted.translation = translation
    self.lifted = lifted
    guard let index = lifted.slots.firstIndex(where: { $0.contains(lifted.center) }), pinned.pins.indices.contains(index)
    else { return }
    withAnimation(.snappy(duration: 0.25)) { pinned.move(lifted.pin.id, to: pinned.pins[index].id) }
  }

  /// Settles the pin into its new place.
  private func putDown() {
    guard let lifted, let index = pinned.pins.firstIndex(where: { $0.id == lifted.pin.id }) else {
      self.lifted = nil
      return
    }
    let slot = lifted.slots.indices.contains(index) ? lifted.slots[index] : lifted.origin
    withAnimation(.snappy(duration: 0.2)) {
      self.lifted?.held = false
      self.lifted?.translation = CGSize(width: slot.midX - lifted.origin.midX, height: slot.midY - lifted.origin.midY)
    } completion: {
      self.lifted = nil
    }
  }

  private func unpin(_ pin: PinnedProfile) {
    withAnimation { pinned.toggle(pin.profile) }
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

/// A hold anywhere on the view behind this, then the finger's movement, in
/// that view's coordinates. SwiftUI's own hold-and-drag gesture stops the
/// screen from scrolling when a swipe starts on it; UIKit's doesn't.
private struct HoldGesture: UIViewRepresentable {
  let onChange: (UIGestureRecognizer.State, CGPoint) -> Void

  func makeUIView(context: Context) -> HoldView { HoldView() }
  func updateUIView(_ view: HoldView, context: Context) { view.onChange = onChange }

  final class HoldView: UIView, UIGestureRecognizerDelegate {
    var onChange: ((UIGestureRecognizer.State, CGPoint) -> Void)?
    private lazy var recognizer: UILongPressGestureRecognizer = {
      let recognizer = UILongPressGestureRecognizer(target: self, action: #selector(held))
      recognizer.minimumPressDuration = 0.35
      recognizer.delegate = self
      return recognizer
    }()

    /// Touches go to the SwiftUI content in front, so the recognizer sits on
    /// the scroll view around both.
    override func didMoveToWindow() {
      super.didMoveToWindow()
      recognizer.view?.removeGestureRecognizer(recognizer)
      guard window != nil else { return }
      var ancestor = superview
      while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
      ancestor?.addGestureRecognizer(recognizer)
    }

    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
      bounds.contains(touch.location(in: self))
    }

    /// Alongside the button's own touch handling, but never while scrolling.
    func gestureRecognizer(
      _ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
    ) -> Bool {
      !(other is UIPanGestureRecognizer)
    }

    @objc private func held() { onChange?(recognizer.state, recognizer.location(in: self)) }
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
