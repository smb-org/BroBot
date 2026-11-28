import type { CSSProperties, ReactElement, ReactNode } from "react";

import "./alert-card.css";

export interface OverlayAlertCardProps {
  operationId?: string;
  text: string;
  avatarUrl?: string;
  imageUrl?: string;
  audio?: ReactNode;
  style?: CSSProperties;
  preview?: boolean;
}

/** Shared card presentation for the live alert and settings preview. */
export const OverlayAlertCard = ({
  operationId,
  text,
  avatarUrl,
  imageUrl,
  audio,
  style,
  preview = false,
}: OverlayAlertCardProps): ReactElement => <section
  className={`overlay-alert${avatarUrl === undefined ? "" : " overlay-alert--avatar"}${preview ? " overlay-alert--preview" : ""}`}
  {...(operationId === undefined ? {} : { "data-alert-id": operationId })}
  style={style}
  role="status"
  aria-live="polite"
>
  {avatarUrl === undefined ? null : <img className="overlay-alert__avatar" src={avatarUrl} alt="" />}
  {imageUrl === undefined ? null : <img className="overlay-alert__image" src={imageUrl} alt="" />}
  {text.length === 0 ? null : <p className="overlay-alert__text">{text}</p>}
  {audio}
</section>;
