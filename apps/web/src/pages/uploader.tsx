import { MediaStorageNotice } from "@/components/Images/MediaStorageNotice";
import { ImageUploader } from "@/components/Images/ImageUploader";
import { useBlogId } from "@/hooks/use-blog-id";

export default function Uploader() {
  const blogId = useBlogId();

  return (
    <div className="flex-x-center flex-y-center py-24">
      <div>
        <MediaStorageNotice />
        <ImageUploader blogId={blogId} />
      </div>
    </div>
  );
}
