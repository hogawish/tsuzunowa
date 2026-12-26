/** The text of the menu item, with the reason when it cannot be used. */
export const NodeMoveLabel = ({ canMove }: { canMove: boolean }) => (
  <span>
    Move to…
    {!canMove && (
      <span className="block text-xs">
        Only people who manage this Space can move things
      </span>
    )}
  </span>
);
