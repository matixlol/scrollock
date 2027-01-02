import Foundation
import Observation

public struct PinnedProfile: Codable, Equatable, Identifiable, Sendable {
  public var profile: ProfileResult
  /// The picture itself, because Instagram's picture links expire after a few days.
  public var avatar: Data?
  public var id: String { profile.id }
}

/// The profiles pinned to the home screen, in display order. New pins go last.
/// They stay on this device.
@MainActor @Observable
public final class PinnedProfiles {
  public private(set) var pins: [PinnedProfile]
  @ObservationIgnored private let defaults: UserDefaults
  private static let key = "pinnedProfiles"

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    pins = defaults.data(forKey: Self.key).flatMap { try? JSONDecoder().decode([PinnedProfile].self, from: $0) } ?? []
  }

  public func contains(_ profile: ProfileResult) -> Bool {
    pins.contains { $0.id == profile.id }
  }

  public func toggle(_ profile: ProfileResult) {
    if contains(profile) {
      pins.removeAll { $0.id == profile.id }
    } else {
      pins.append(PinnedProfile(profile: profile))
    }
    save()
  }

  /// Moves a pin to where `target` is, shifting the pins in between.
  public func move(_ id: PinnedProfile.ID, to target: PinnedProfile.ID) {
    guard id != target, let from = pins.firstIndex(where: { $0.id == id }),
      let to = pins.firstIndex(where: { $0.id == target })
    else { return }
    pins.insert(pins.remove(at: from), at: to)
    save()
  }

  public func setAvatar(_ data: Data, for id: PinnedProfile.ID) {
    guard let index = pins.firstIndex(where: { $0.id == id }) else { return }
    pins[index].avatar = data
    save()
  }

  private func save() {
    defaults.set(try? JSONEncoder().encode(pins), forKey: Self.key)
  }
}
