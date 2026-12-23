const express = require('express');
const ctrl = require('../controllers/fleet.controller');
const { authenticate, authorize } = require('../middlewares/auth');
const { uploadSingle } = require('../middlewares/upload');

const router = express.Router();
router.use(authenticate);

const read = authorize('fleet.read');
const create = authorize('fleet.create');
const edit = authorize('fleet.update');
const del = authorize('fleet.delete');

router.get('/meta', read, ctrl.meta);
router.get('/dashboard', read, ctrl.dashboard);
router.get('/alerts', read, ctrl.alerts);

// Vehicle pick-list for forms outside Fleet (assign a pickup, outbound).
router.get('/vehicles/options', authorize('fleet.read', 'operations.update', 'outbound.update'), ctrl.vehicleOptions);
router.get('/vehicles', read, ctrl.listVehicles);
router.post('/vehicles', create, ctrl.createVehicle);
router.get('/vehicles/:id', read, ctrl.getVehicle);
router.put('/vehicles/:id', edit, ctrl.updateVehicle);
router.post('/vehicles/:id/status', edit, ctrl.setVehicleStatus);
router.post('/vehicles/:id/photo', edit, uploadSingle('photo'), ctrl.vehiclePhoto);
router.delete('/vehicles/:id', del, ctrl.deleteVehicle);
router.post('/vehicles/:id/documents', create, uploadSingle('file'), ctrl.addDocument);
router.put('/vehicles/:id/documents/:docId', edit, uploadSingle('file'), ctrl.updateDocument);
router.delete('/vehicles/:id/documents/:docId', del, ctrl.removeDocument);
router.get('/vehicles/:id/plans', read, ctrl.listPlans);
router.post('/vehicles/:id/plans', create, ctrl.createPlan);
router.put('/vehicles/:id/plans/:planId', edit, ctrl.updatePlan);
router.delete('/vehicles/:id/plans/:planId', del, ctrl.removePlan);

router.get('/trips', read, ctrl.listTrips);
router.get('/trips/board', read, ctrl.tripBoard);
router.post('/trips/check', authorize('fleet.read', 'operations.update'), ctrl.checkTrip);
router.post('/trips/suggest', authorize('fleet.read', 'operations.update'), ctrl.suggestVehicles);
router.get('/trips/:id', read, ctrl.getTrip);
router.post('/trips', create, ctrl.createTrip);
router.put('/trips/:id', edit, ctrl.updateTrip);
router.post('/trips/:id/start', edit, ctrl.startTrip);
router.post('/trips/:id/complete', edit, ctrl.completeTrip);
router.post('/trips/:id/cancel', edit, ctrl.cancelTrip);
router.delete('/trips/:id', del, ctrl.deleteTrip);

router.get('/fuel', read, ctrl.listFuel);
router.get('/fuel/hint/:vehicleId', read, ctrl.fuelHint);
router.post('/fuel', create, uploadSingle('receipt'), ctrl.createFuel);
router.put('/fuel/:id', edit, uploadSingle('receipt'), ctrl.updateFuel);
router.delete('/fuel/:id', del, ctrl.deleteFuel);

router.get('/maintenance', read, ctrl.listService);
router.get('/maintenance/upcoming', read, ctrl.upcomingService);
router.post('/maintenance', create, uploadSingle('invoice'), ctrl.createService);
router.put('/maintenance/:id', edit, uploadSingle('invoice'), ctrl.updateService);
router.post('/maintenance/:id/start', edit, ctrl.startService);
router.post('/maintenance/:id/complete', edit, uploadSingle('invoice'), ctrl.completeService);
router.post('/maintenance/:id/cancel', edit, ctrl.cancelService);
router.delete('/maintenance/:id', del, ctrl.deleteService);

// Cost queue: Fleet managers see their own costs, Accounts see the same list to approve.
router.get('/costs', authorize('fleet.read', 'accounting.read'), ctrl.costQueue);
router.post('/costs/:kind/:id/approve', authorize('accounting.update'), ctrl.approveCost);
router.post('/costs/:kind/:id/reject', authorize('accounting.update'), ctrl.rejectCost);
router.post('/costs/:kind/:id/resubmit', edit, ctrl.resubmitCost);
router.get('/other-costs', read, ctrl.listOther);
router.post('/other-costs', create, uploadSingle('file'), ctrl.createOther);
router.put('/other-costs/:id', edit, uploadSingle('file'), ctrl.updateOther);
router.delete('/other-costs/:id', del, ctrl.deleteOther);

router.get('/drivers', read, ctrl.listDrivers);
router.get('/drivers/:userId', read, ctrl.getDriver);
router.put('/drivers/:userId', edit, uploadSingle('licence'), ctrl.saveDriver);

module.exports = router;
