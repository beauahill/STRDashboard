// The owner's listing, carried over from the Guesty booking site before it was switched off: the text for the
// direct booking page and the photos in ./photos. It fills the Booking site page for the one Beds24 property
// (see applyPreset in ../site.js); everything stays editable there, and blanking a field brings this text back.
// Not included on purpose: the street address, contact details, prices, fees and the cancellation policy.
export const LISTING_PRESET = {
  name: 'Cozy Craftsman Home Near UW',
  title: 'Cozy Craftsman Home Near UW',
  bedrooms: 4, beds: 5, bathrooms: 2,

  intro: `A classic craftsman bungalow on a residential street in north Laramie: 5 blocks from the northwest corner of the University of Wyoming campus, 8 blocks from the north end of downtown and 2 blocks from LaBonte Park.

Four bedrooms and two full bathrooms are split across two floors, and each floor has its own living room and smart TV, so two families or a group of friends can spread out. Downstairs there is a wet bar with its own TV for game day. Outside you get a big backyard with a patio table, and off-street parking in the driveway.

It works well for game weekends, graduation and move-in, family visits and work trips. There are two desks with monitors and docking stations if you need to get something done.`,

  highlights: `4 bedrooms, 5 beds, 2 full bathrooms
5 blocks to the UW campus, 8 to downtown
Two living rooms with 65" and 55" smart TVs
Basement wet bar with its own fridge and TV
Two desks with monitors and docking stations
Full kitchen with dishwasher and coffee maker
Big backyard with patio seating
Off-street parking in the driveway
Pets welcome (fee applies, ask first)
Self check-in with your own door code`,

  space: `Main floor
You come in through a sunroom that doubles as a workspace, with a desk, monitors and a docking station for your laptop. Beyond it is the living room, with a deep sofa and a 65" smart TV, then the kitchen and a dining nook.

The kitchen has a full-size refrigerator, a stove and oven, a microwave, a dishwasher and a coffee maker, along with cookware, dishes, silverware and wine glasses.

Two bedrooms are on this floor: the main bedroom with a queen bed, and a second bedroom with a full bed. Each has its own closet. They share a full bathroom with a tub and shower, reached from the hallway.

Downstairs
The basement is where everyone ends up. There is a second living room with a 55" smart TV, and a wet bar with stools, a sink, a fridge, a microwave and its own TV. Pull up a stool with a cold one and watch the game.

Two more bedrooms are down here: one with a queen bed and a closet, and a bunk room with a full bed below and a twin above, plus a second desk with monitors and a docking station. The downstairs bathroom has a walk-in shower and a separate tub.

Outside
The backyard is large, with a patio table and chairs. Park off the street in the driveway beside the house. You have the whole property to yourselves except the fenced shed (tiny home) in the backyard.`,

  sleeping: `Main bedroom (main floor): 1 queen bed
Bedroom 2 (main floor): 1 full bed
Bedroom 3 (downstairs): 1 queen bed
Bunk room (downstairs): 1 full bed and 1 twin bed`,

  amenities: `Kitchen and dining: Full kitchen, Refrigerator and freezer, Stove and oven, Microwave, Dishwasher, Coffee maker and coffee, Cookware, Dishes and silverware, Wine glasses, Dining table
Living and entertainment: 65" smart TV upstairs, 55" smart TV downstairs, Wet bar with fridge and TV, Wi-Fi
Work: Two laptop-friendly desks, Monitors and docking stations
Bedrooms and bathrooms: Bed linens, Extra pillows and blankets, Towels and essentials, Shampoo and shower gel, Hair dryer, Iron, Closets and clothing storage, Plenty of hot water
Comfort: Heating, Ceiling fans
Outside and parking: Large backyard, Patio with outdoor seating, Off-street driveway parking, Free street parking
Safety: Smoke detector, Carbon monoxide detector, Fire extinguisher, First aid kit
Also here: Cleaning products, Pets welcome with a fee`,

  goodToKnow: `This is an older home, with the character that comes with one: the floors creak, the heating is uneven from room to room, and it can be drafty in winter.
The basement ceiling is low, especially on the stairs. Taller guests, mind your head.
The two main-floor bedrooms share one bathroom, reached from the hallway.
The bunk room does not have a closet.
The fenced shed (tiny home) in the backyard is not part of the rental.
Laramie sits at 7,200 feet. Drink plenty of water for the first day or two, and pack layers: evenings are cool even in summer.`,

  neighbourhood: `The house is in a residential neighbourhood just north of campus and downtown, close enough to walk to most of what brings people to Laramie.

University of Wyoming: the northwest corner of campus is 5 blocks away. War Memorial Stadium and the Arena-Auditorium are on the far side of campus, about a mile and a half from the house, which is a short drive or roughly a half-hour walk.

Downtown Laramie: the north end of the historic downtown is 8 blocks away, with restaurants, breweries, coffee shops and local stores.

LaBonte Park: 2 blocks away, with a walking path around the pond, a playground and a skate park.

Further out: Vedauwoo and the Pole Mountain trails are about 20 to 25 minutes east. The Snowy Range, with its hiking, lakes and ski area, is about 45 minutes west.

Getting here: Laramie Regional Airport is about 10 minutes away, Cheyenne about 50 miles, Fort Collins about 65 miles, and Denver International Airport around two and a half hours by car. In winter, check the I-80 road report before you set out.`,

  houseRules: `No smoking.
No parties or events.
Pets are welcome for an additional fee. Tell us before you book so we can add it.
Please keep to the number of guests on your booking.
The fenced shed (tiny home) in the backyard is off limits.`,

  // In page order: the first is the big photo, the next four fill the grid beside it.
  photos: [
    ['01.jpg', 'The house from the street'],
    ['11.jpg', 'Living room with the 65-inch smart TV'],
    ['29.jpg', 'Basement wet bar'],
    ['12.jpg', 'Main bedroom with a queen bed'],
    ['10.jpg', 'Kitchen'],
    ['07.jpg', 'Living room sofa'],
    ['06.jpg', 'Living room'],
    ['03.jpg', 'Sunroom workspace with desk and monitors'],
    ['04.jpg', 'Sunroom, looking into the living room'],
    ['05.jpg', 'Front entry and sunroom'],
    ['14.jpg', 'Kitchen with dishwasher, stove and microwave'],
    ['09.jpg', 'Dining nook'],
    ['15.jpg', 'Coffee station'],
    ['13.jpg', 'Main bedroom and closet'],
    ['16.jpg', 'Bedroom 2 with a full bed'],
    ['17.jpg', 'Bedroom 2'],
    ['24.jpg', 'Bedroom 2'],
    ['21.jpg', 'Main-floor hallway'],
    ['19.jpg', 'Main-floor bathroom'],
    ['22.jpg', 'Main-floor bathroom vanity'],
    ['23.jpg', 'Main-floor bathroom vanity'],
    ['25.jpg', 'Main-floor tub and shower'],
    ['20.jpg', 'Main-floor tub and shower'],
    ['18.jpg', 'Stairs down to the basement'],
    ['26.jpg', 'Downstairs living room'],
    ['28.jpg', 'Downstairs living room with the 55-inch smart TV'],
    ['27.jpg', 'Downstairs living room'],
    ['30.jpg', 'Wet bar and stools'],
    ['31.jpg', 'Bar sink, fridge and microwave'],
    ['34.jpg', 'Downstairs queen bedroom'],
    ['35.jpg', 'Bunk room with a full and a twin bed'],
    ['36.jpg', 'Bunk room'],
    ['38.jpg', 'Bunk room desk with monitors'],
    ['37.jpg', 'Bunk room workspace'],
    ['32.jpg', 'Downstairs bathroom with walk-in shower and tub'],
    ['33.jpg', 'Downstairs bathroom and hallway'],
    ['08.jpg', 'Backyard patio'],
    ['39.jpg', 'Backyard'],
    ['02.jpg', 'Driveway parking beside the house'],
  ],
};
