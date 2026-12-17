import { useState } from 'react';
import { X } from 'lucide-react';
import { dailyImageUrl, type DailyImage } from '@multivac/contracts';
import { ImagePreview } from '../assistant/image-gallery.js';
import { Tooltip } from '../../components/tooltip.js';

export function DailyImageThumbnail({ url, name, disabled, onPreview, onRemove }: {
  url: string; name: string; disabled: boolean; onPreview(): void; onRemove(): void;
}) {
  return <div className="daily-entry-image">
    <Tooltip content={`点击放大查看 ${name}`}><button type="button" className="daily-entry-image-preview" aria-label={`查看大图 ${name}`} onClick={onPreview}>
      {url && <img src={url} alt={name} />}
    </button></Tooltip>
    <Tooltip content="移除图片"><button type="button" className="daily-entry-image-remove" aria-label={`移除 ${name}`} disabled={disabled} onClick={onRemove}>
      <X size={10} strokeWidth={2.5} aria-hidden="true" />
    </button></Tooltip>
  </div>;
}

export function DailyItemImages({ images, portalRoot }: {
  images: readonly DailyImage[]; portalRoot?: HTMLElement | null;
}) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  if (!images.length) return null;

  return <>
    <div className="daily-item-images" role="group" aria-label="附带图片">
      {images.map((image, index) => {
        const label = !image.name || image.name === 'image.png' ? `图片 ${index + 1}` : image.name;
        return <Tooltip key={image.id} content={`点击放大查看 ${label}`}><button type="button" className="daily-item-image"
          aria-label={`查看大图 ${label}`} onClick={() => setPreviewIndex(index)}>
          <img src={dailyImageUrl(image.id)} alt={label} loading="lazy" />
        </button></Tooltip>;
      })}
    </div>
    {previewIndex !== null && previewIndex < images.length && <ImagePreview
      sources={images.map((image, index) => ({ url: dailyImageUrl(image.id), alt: !image.name || image.name === 'image.png' ? `图片 ${index + 1}` : image.name }))}
      start={previewIndex} close={() => setPreviewIndex(null)} portalRoot={portalRoot ?? null} />}
  </>;
}
