-- The two FAQ answers of migration 0012 named the production portal, so every server's landing page sent students there.
-- They now say {register_url} and {login_url}, which the landing page shows as this server's registration and login pages
-- (Manage → CMS, else PORTAL_REGISTER_URL / PORTAL_LOGIN_URL, else PORTAL_URL + /register, /login). Only the answers as
-- migration 0012 wrote them: an answer someone has edited is left alone.
UPDATE cms_faqs SET answer = 'Register on the official portal: {register_url}'
WHERE answer = 'Register on the official portal: https://ipp.sumago.ai/register';

UPDATE cms_faqs SET answer = 'Log in to your account at: {login_url}'
WHERE answer = 'Log in to your account at: https://ipp.sumago.ai/login';
