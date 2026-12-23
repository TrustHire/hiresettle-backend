import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { CompanyReview } from './entities/company-review.entity';
import { CompanyReviewReply } from './entities/company-review-reply.entity';
import { Engagement } from '../engagements/entities/engagement.entity';
import { EngagementStatus } from '../engagements/enums/engagement-status.enum';
import { UserRole } from '../users/enums/user-role.enum';
import { CompanyReviewsService } from './company-reviews.service';

type MockRepo<T> = Partial<Record<keyof Repository<T>, jest.Mock>>;

const createMockRepo = <T>(): MockRepo<T> => ({
  findOne: jest.fn(),
  find: jest.fn(),
  findAndCount: jest.fn(),
  save: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
  createQueryBuilder: jest.fn(),
});

const DAY_MS = 24 * 60 * 60 * 1000;

const makeEngagement = (overrides: Partial<Engagement> = {}): Engagement =>
  ({
    id: 'eng-1',
    status: EngagementStatus.COMPLETED,
    recruiterId: 'recruiter-1',
    companyId: 'company-1',
    ...overrides,
  }) as Engagement;

const makeReview = (overrides: Partial<CompanyReview> = {}): CompanyReview =>
  ({
    id: 'review-1',
    engagementId: 'eng-1',
    companyId: 'company-1',
    recruiterId: 'recruiter-1',
    rating: 4,
    comment: 'Great communication',
    hidden: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as CompanyReview;

describe('CompanyReviewsService', () => {
  let service: CompanyReviewsService;
  let reviewsRepo: MockRepo<CompanyReview>;
  let repliesRepo: MockRepo<CompanyReviewReply>;
  let engagementsRepo: MockRepo<Engagement>;

  beforeEach(async () => {
    reviewsRepo = createMockRepo<CompanyReview>();
    repliesRepo = createMockRepo<CompanyReviewReply>();
    engagementsRepo = createMockRepo<Engagement>();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CompanyReviewsService,
        { provide: getRepositoryToken(CompanyReview), useValue: reviewsRepo },
        { provide: getRepositoryToken(CompanyReviewReply), useValue: repliesRepo },
        { provide: getRepositoryToken(Engagement), useValue: engagementsRepo },
      ],
    }).compile();

    service = module.get<CompanyReviewsService>(CompanyReviewsService);
  });

  describe('createReview eligibility', () => {
    it('rejects a review when the engagement is not COMPLETED', async () => {
      engagementsRepo.findOne!.mockResolvedValue(
        makeEngagement({ status: EngagementStatus.IN_PROGRESS }),
      );

      await expect(
        service.createReview('company-1', 'recruiter-1', UserRole.RECRUITER, {
          engagementId: 'eng-1',
          rating: 5,
          comment: 'Fast payment',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(reviewsRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a review when the engagement does not exist', async () => {
      engagementsRepo.findOne!.mockResolvedValue(null);

      await expect(
        service.createReview('company-1', 'recruiter-1', UserRole.RECRUITER, {
          engagementId: 'missing',
          rating: 5,
          comment: 'Fast payment',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rejects a review from a non-recruiter caller', async () => {
      engagementsRepo.findOne!.mockResolvedValue(makeEngagement());

      await expect(
        service.createReview('company-1', 'company-user-1', UserRole.COMPANY, {
          engagementId: 'eng-1',
          rating: 5,
          comment: 'Fast payment',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(reviewsRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a review when the caller is not the engagement recruiter', async () => {
      engagementsRepo.findOne!.mockResolvedValue(makeEngagement({ recruiterId: 'other-recruiter' }));

      await expect(
        service.createReview('company-1', 'recruiter-1', UserRole.RECRUITER, {
          engagementId: 'eng-1',
          rating: 5,
          comment: 'Fast payment',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a duplicate review for the same engagement', async () => {
      engagementsRepo.findOne!.mockResolvedValue(makeEngagement());
      reviewsRepo.findOne!.mockResolvedValue(makeReview());

      await expect(
        service.createReview('company-1', 'recruiter-1', UserRole.RECRUITER, {
          engagementId: 'eng-1',
          rating: 5,
          comment: 'Second review',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(reviewsRepo.save).not.toHaveBeenCalled();
    });

    it('creates a review for a completed engagement by its recruiter', async () => {
      engagementsRepo.findOne!.mockResolvedValue(makeEngagement());
      reviewsRepo.findOne!.mockResolvedValue(null);
      reviewsRepo.create!.mockImplementation((dto) => dto as CompanyReview);
      reviewsRepo.save!.mockImplementation(async (entity) => ({ id: 'review-1', ...entity }));

      const result = await service.createReview('company-1', 'recruiter-1', UserRole.RECRUITER, {
        engagementId: 'eng-1',
        rating: 5,
        comment: 'Fast payment',
      });

      expect(reviewsRepo.save).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        engagementId: 'eng-1',
        companyId: 'company-1',
        rating: 5,
        comment: 'Fast payment',
      });
    });
  });

  describe('editReview 14-day window', () => {
    it('allows editing within 14 days of creation', async () => {
      const review = makeReview({ createdAt: new Date(Date.now() - 5 * DAY_MS) });
      reviewsRepo.findOne!.mockResolvedValue(review);
      reviewsRepo.save!.mockImplementation(async (entity) => entity);

      const result = await service.editReview('review-1', 'recruiter-1', UserRole.RECRUITER, {
        rating: 3,
        comment: 'Updated comment',
      });

      expect(reviewsRepo.save).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ rating: 3, comment: 'Updated comment' });
    });

    it('rejects editing after 14 days', async () => {
      const review = makeReview({ createdAt: new Date(Date.now() - 15 * DAY_MS) });
      reviewsRepo.findOne!.mockResolvedValue(review);

      await expect(
        service.editReview('review-1', 'recruiter-1', UserRole.RECRUITER, {
          rating: 3,
          comment: 'Too late',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(reviewsRepo.save).not.toHaveBeenCalled();
    });

    it('rejects editing by a user other than the review author', async () => {
      const review = makeReview({ createdAt: new Date() });
      reviewsRepo.findOne!.mockResolvedValue(review);

      await expect(
        service.editReview('review-1', 'other-recruiter', UserRole.RECRUITER, {
          rating: 3,
          comment: 'Not mine',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('replies', () => {
    it('allows a company to post one reply per review', async () => {
      reviewsRepo.findOne!.mockResolvedValue(makeReview());
      repliesRepo.findOne!.mockResolvedValue(null);
      repliesRepo.create!.mockImplementation((dto) => dto as CompanyReviewReply);
      repliesRepo.save!.mockImplementation(async (entity) => ({ id: 'reply-1', ...entity }));

      const result = await service.addReply('review-1', 'company-1', UserRole.COMPANY, {
        body: 'Thanks for the feedback!',
      });

      expect(repliesRepo.save).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ reviewId: 'review-1', body: 'Thanks for the feedback!' });
    });

    it('rejects a second reply to the same review', async () => {
      reviewsRepo.findOne!.mockResolvedValue(makeReview());
      repliesRepo.findOne!.mockResolvedValue({ id: 'reply-1', reviewId: 'review-1' } as CompanyReviewReply);

      await expect(
        service.addReply('review-1', 'company-1', UserRole.COMPANY, { body: 'Second reply' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(repliesRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a reply from a non-company caller', async () => {
      reviewsRepo.findOne!.mockResolvedValue(makeReview());

      await expect(
        service.addReply('review-1', 'recruiter-1', UserRole.RECRUITER, { body: 'Not allowed' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects a reply from a different company than the reviewed one', async () => {
      reviewsRepo.findOne!.mockResolvedValue(makeReview({ companyId: 'company-1' }));

      await expect(
        service.addReply('review-1', 'company-2', UserRole.COMPANY, { body: 'Wrong company' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('admin hide behaviour', () => {
    it('allows an admin to hide a review', async () => {
      const review = makeReview({ hidden: false });
      reviewsRepo.findOne!.mockResolvedValue(review);
      reviewsRepo.save!.mockImplementation(async (entity) => entity);

      const result = await service.setHidden('review-1', true, UserRole.ADMIN);

      expect(reviewsRepo.save).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ hidden: true });
    });

    it('rejects hiding a review by a non-admin', async () => {
      reviewsRepo.findOne!.mockResolvedValue(makeReview());

      await expect(service.setHidden('review-1', true, UserRole.COMPANY)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      expect(reviewsRepo.save).not.toHaveBeenCalled();
    });

    it('excludes hidden reviews from the public listing', async () => {
      reviewsRepo.findAndCount!.mockResolvedValue([[makeReview()], 1]);

      await service.listCompanyReviews('company-1', { page: 1, limit: 10 });

      expect(reviewsRepo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ companyId: 'company-1', hidden: false }),
        }),
      );
    });
  });

  describe('average rating', () => {
    it('calculates the average rating from visible reviews', async () => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ average: '4.25', count: '4' }),
      };
      reviewsRepo.createQueryBuilder!.mockReturnValue(qb);

      const result = await service.getAverageRating('company-1');

      expect(result).toEqual({ averageRating: 4.25, reviewCount: 4 });
      expect(qb.andWhere).toHaveBeenCalledWith('review.hidden = :hidden', { hidden: false });
    });

    it('returns a zero average when there are no reviews', async () => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getRawOne: jest.fn().mockResolvedValue({ average: null, count: '0' }),
      };
      reviewsRepo.createQueryBuilder!.mockReturnValue(qb);

      const result = await service.getAverageRating('company-1');

      expect(result).toEqual({ averageRating: 0, reviewCount: 0 });
    });
  });
});