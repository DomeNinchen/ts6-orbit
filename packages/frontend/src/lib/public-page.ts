/** The public pages anyone may open without signing in: the embed widget and the public server page (#555). */
export const isPublicPagePath = (pathname: string): boolean => pathname.startsWith('/widget/') || pathname.startsWith('/s/');
