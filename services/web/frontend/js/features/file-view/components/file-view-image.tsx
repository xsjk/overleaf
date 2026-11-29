import publicPath from '@/utils/public-path'
import { useProjectContext } from '../../../shared/context/project-context'
import { BinaryFile } from '@/features/file-view/types/binary-file'

export default function FileViewImage({
  file,
  onLoad,
  onError,
}: {
  file: BinaryFile
  onLoad: () => void
  onError: () => void
}) {
  const { projectId } = useProjectContext()
  return (
    <img
      src={publicPath(`/project/${projectId}/blob/${file.hash}`)}
      onLoad={onLoad}
      onError={onError}
      alt={file.name}
    />
  )
}
