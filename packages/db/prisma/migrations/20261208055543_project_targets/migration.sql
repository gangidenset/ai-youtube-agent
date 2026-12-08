-- AlterTable
ALTER TABLE "video_projects" ADD COLUMN     "targets" TEXT[] DEFAULT ARRAY[]::TEXT[];
