/** Bounded candidate order shared by card creation and transfer packing. */
export function* freeSpotCandidates(x, y, { radii = 40, steps = 8, spacing = 45 } = {}) {
  for (let radius = 0; radius < radii; radius++) {
    for (let step = 0; step < steps; step++) {
      yield {
        x: x + Math.cos(step * 0.785) * radius * spacing,
        y: y + Math.sin(step * 0.785) * radius * spacing
      };
    }
  }
}
