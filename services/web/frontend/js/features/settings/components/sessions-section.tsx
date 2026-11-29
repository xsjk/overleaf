import publicPath from '@/utils/public-path'
import { useTranslation } from 'react-i18next'

function SessionsSection() {
  const { t } = useTranslation()

  return (
    <>
      <h3>{t('sessions')}</h3>
      <a href={publicPath('/user/sessions')}>{t('manage_sessions')}</a>
    </>
  )
}

export default SessionsSection
